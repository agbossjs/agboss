/**
 * #1464, #864 (decision 127): the `eval` stage of `agboss gate run` — the suites the trigger names run on the
 * application with the policy's mode and limits, through the machinery of `eval run --all`. What the policy decides a
 * flag cannot undo; every refusal comes before the first model call; each failure keeps its layer's exit code.
 * (`protected` and `release` start with the supply-chain stage, which asks the network: the end-to-end cases use
 * `pull-request` and `schedule`; the plan itself is the same for every trigger — tests/cli/gate-eval-plan.test.ts.)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;

/** A project root holding the policy given. */
function project(policy: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-gate-eval-"));
  writeFileSync(join(cwd, "gates.yaml"), policy);
  return cwd;
}

const EMPTY = new URL(
  "../fixtures/cli/gate-eval-empty/gate-eval-empty.application.ts",
  import.meta.url,
).pathname;

const gate = (cwd: string, trigger: string, ...more: string[]): Promise<AgbossCall> =>
  agboss(["gate", "run", trigger, "--application", APPLICATION, "--json", ...more], cwd);

interface Run {
  readonly stages: readonly { stage: string; status: string; exitCode: number }[];
  readonly pending: readonly string[];
  readonly failedStage?: string;
  readonly deferred?: readonly string[];
  readonly eval?: {
    mode: string;
    suites: string[];
    skipped: string[];
    spentUsd: number;
    limits: object;
  };
}
const resultOf = (call: AgbossCall): Run => envelope(call).result as Run;
const errorOf = (call: AgbossCall) => envelope(call).error as { code: string; exitCode: number };

const PR = (line: string): string => `gates:\n  pull-request:\n    eval: ${line}\n`;
const TABLE = "steady-eval-suite · lookup-workflow";

describe("#864: gate run — the eval stage", () => {
  it("runs every suite of the application after the gate, with the policy's mode and limits; the stage is no longer pending", async () => {
    const cwd = project(PR("{ mode: stability, maxSpend: 5 USD, maxTokens: 1000000 }"));

    const call = await gate(cwd, "pull-request");

    expect(call.code, call.stderr).toBe(0);
    const result = resultOf(call);
    expect(result.stages.map((one) => [one.stage, one.status])).toEqual([
      ["language", "passed"],
      ["gate", "passed"],
      ["eval", "passed"],
    ]);
    expect(result.pending).toEqual([]);
    expect(result.eval).toMatchObject({
      mode: "stability",
      suites: ["second-eval-suite", "steady-eval-suite"],
      limits: { maxSpendUsd: 5, maxTokens: 1000000 },
    });
    expect(call.stderr).toContain(TABLE);
    expect(call.stderr).toContain("2 suites · spent $");
  });

  it("a trigger that declares no eval line has no eval stage", async () => {
    const call = await gate(project("gates:\n  pull-request: {}\n"), "pull-request");

    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call).stages.map((one) => one.stage)).toEqual(["language", "gate"]);
    expect(resultOf(call).eval).toBeUndefined();
  });

  it("runs the suites the policy names and no other", async () => {
    const call = await gate(
      project(PR("{ maxTokens: 1000000, suites: [steady-eval-suite] }")),
      "pull-request",
    );

    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call).eval?.suites).toEqual(["steady-eval-suite"]);
    expect(call.stderr).not.toContain("second-eval-suite ·");
  });

  it("is run on a schedule with its own trigger: every suite, whole", async () => {
    const call = await gate(
      project(
        "gates:\n  schedule:\n    eval: { suites: [steady-eval-suite], every: 6h, replayCache: false, maxSpend: 1 USD, maxTokens: 200000 }\n",
      ),
      "schedule",
    );

    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call).eval).toMatchObject({ mode: "stability", suites: ["steady-eval-suite"] });
  });
});

describe("#864: the stage is not dodged by its suites line", () => {
  it("an application with no eval suite fails a gate that asks for the eval: exit 7, never a stage that ran nothing", async () => {
    const call = await agboss(
      ["gate", "run", "pull-request", "--application", EMPTY, "--json"],
      project(PR("{}")),
    );

    expect(call.code).toBe(7);
    expect(errorOf(call)).toMatchObject({ code: "gates.invalid", exitCode: 7 });
    expect(resultOf(call).stages.at(-1)).toEqual({ stage: "eval", status: "failed", exitCode: 7 });
  });

  it("a schedule that selects what changed runs every suite: only a pull request selects, the gate's own trigger decides", async () => {
    const call = await gate(
      project(
        "gates:\n  schedule:\n    eval: { suites: affected, maxSpend: 1 USD, maxTokens: 1000000 }\n",
      ),
      "schedule",
    );

    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call).eval).toMatchObject({
      suites: ["second-eval-suite", "steady-eval-suite"],
      skipped: [],
    });
  });

  it("a suite the policy names that the application does not have is exit 7, and nothing ran", async () => {
    // a suite renamed or deleted must not turn the gate into one that runs less than it names
    const call = await gate(
      project(PR("{ suites: [steady-eval-suite, renamed-eval-suite] }")),
      "pull-request",
    );

    expect(call.code).toBe(7);
    expect(errorOf(call)).toMatchObject({ code: "gates.invalid", exitCode: 7 });
    expect(call.stderr).not.toContain(TABLE);
    expect(resultOf(call).failedStage).toBe("eval");
  });

  it("a list that names no suite, and a name that is a glob or a path, run nothing and fail", async () => {
    for (const line of ["{ suites: [] }", '{ suites: ["*"] }', '{ suites: ["../steady"] }']) {
      const call = await gate(project(PR(line)), "pull-request");

      expect(call.code, line).toBe(7);
      expect(errorOf(call).code).toBe("gates.invalid");
      expect(call.stderr).not.toContain(TABLE);
    }
  });

  it("a pull request that selects what changed needs the base branch to say what changed, not the tree under review", async () => {
    const call = await gate(
      project(PR("{ maxTokens: 1000000, suites: affected }")),
      "pull-request",
    );

    expect(call.code).toBe(2);
    expect(errorOf(call).code).toBe("usage.option-missing");
    expect(call.stderr).not.toContain(TABLE);
  });

  it("a flag that would weaken the gate is not an option of gate run", async () => {
    for (const flag of ["--no-baseline", "--skip-judge-gate", "--save-baseline", "--trigger"]) {
      const call = await gate(project(PR("{}")), "pull-request", flag);

      expect(call.code, flag).toBe(2);
      expect(call.stderr).not.toContain(TABLE);
    }
  });
});

describe("#864: the limits are enforced, fail closed", () => {
  it("a spend limit with no twin in tokens is refused before any model is called", async () => {
    const call = await gate(project(PR("{ maxSpend: 5 USD }")), "pull-request");

    expect(call.code).toBe(7);
    expect(errorOf(call).code).toBe("gates.invalid");
    expect(call.stderr).not.toContain(TABLE);
  });

  it("a limit in spend of nothing stops the run at once: exit 8, eval.budget-exceeded, the eval stage failed", async () => {
    const call = await gate(project(PR("{ maxSpend: 0 USD, maxTokens: 1000 }")), "pull-request");

    expect(call.code).toBe(8);
    expect(errorOf(call)).toMatchObject({ code: "eval.budget-exceeded", exitCode: 8 });
    expect(resultOf(call).stages.at(-1)).toEqual({ stage: "eval", status: "failed", exitCode: 8 });
    expect(resultOf(call).failedStage).toBe("eval");
  });

  it("a limit in tokens stops the run on its own: one meter for the whole stage, not a limit per suite", async () => {
    const call = await gate(project(PR("{ maxTokens: 1 }")), "pull-request");

    expect(call.code).toBe(8);
    expect(errorOf(call).code).toBe("eval.budget-exceeded");
  });
});

describe("#1468: the holdout seam fails closed", () => {
  it("a gate that asks for the hidden set and has no store stops before any model is called: exit 8, eval.holdout-unavailable", async () => {
    const call = await gate(
      project(
        "gates:\n  schedule:\n    eval: { holdout: true, maxSpend: 1 USD, maxTokens: 1000 }\n",
      ),
      "schedule",
    );

    expect(call.code).toBe(8);
    expect(errorOf(call)).toMatchObject({ code: "eval.holdout-unavailable", exitCode: 8 });
    expect(call.stderr).not.toContain(TABLE);
  });

  it("a pull request cannot ask for the hidden set at all: holdout: true there is gates.invalid (#1468)", async () => {
    const call = await gate(project(PR("{ holdout: true }")), "pull-request");

    expect(call.code).toBe(7);
    expect(errorOf(call).code).toBe("gates.invalid");
    expect(call.stderr).not.toContain(TABLE);
  });

  it("an age limit on a pull request is gates.invalid, exit 7: a pull request never reads the hidden set (decision 137)", async () => {
    const call = await gate(project(PR("{ maxTokens: 1000, holdoutMaxAge: 30d }")), "pull-request");

    expect(call.code).toBe(7);
    expect(errorOf(call).code).toBe("gates.invalid");
  });

  it("an age limit on the hidden set cannot be checked without its store: refused, not ignored", async () => {
    const call = await gate(
      project("gates:\n  schedule:\n    eval: { maxTokens: 1000, holdoutMaxAge: 30d }\n"),
      "schedule",
    );

    expect(call.code).toBe(8);
    expect(errorOf(call).code).toBe("eval.holdout-unavailable");
  });
});
