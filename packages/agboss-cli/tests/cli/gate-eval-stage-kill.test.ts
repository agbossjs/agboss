/**
 * #1464, #864: the corners of the eval stage the other tests of it pass through: the options it builds when the command line
 * carried none of the project's, the words of its refusals, what it says and sums up, and how its result is put into `gate run`'s.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { HoldoutStage } from "../../src/cli/gate-eval-holdout.js";
import { evalPlanOf } from "../../src/cli/gate-eval-plan.js";
import { evalRunValuesOf, runContextOf } from "../../src/cli/gate-eval-run.js";
import {
  evalStage,
  reportsOf,
  skippedOf,
  withEval,
  type EvalStage,
  type EvalSummary,
} from "../../src/cli/gate-eval-stage.js";
import type { SuiteDrift } from "../../src/eval/drift-cli.js";
import { readGatesPolicy, type GatesPolicy, type Trigger } from "../../src/cli/gates-policy.js";

const DESK = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;
const EMPTY = new URL(
  "../fixtures/cli/gate-eval-empty/gate-eval-empty.application.ts",
  import.meta.url,
).pathname;

const policyOf = (trigger: Trigger, line: string): GatesPolicy => {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-gate-eval-stage-kill-"));
  writeFileSync(join(cwd, "gates.yaml"), `gates:\n  ${trigger}:\n    eval: ${line}\n`);
  const policy = readGatesPolicy(cwd);
  if (policy === undefined) throw new Error("no policy");
  return policy;
};

const contextOf = (
  application: string,
  values: CommandContext["values"] = {},
): CommandContext & { readonly said: string[] } => {
  const said: string[] = [];
  return {
    command: "gate run",
    values: { application, ...values },
    positionals: ["run", "schedule"],
    json: false,
    io: {
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: {},
      cwd: mkdtempSync(join(tmpdir(), "agboss-gate-eval-stage-kill-cwd-")),
      stdinIsTTY: true,
      registerTypeScript: false,
    },
    say: (line) => said.push(line),
    warn: (line) => said.push(line),
    said,
  };
};

describe("the options of the run", () => {
  it("are no key for an option the command line did not carry", () => {
    const plan = evalPlanOf(policyOf("schedule", "{ maxTokens: 900000 }"), "schedule");

    const values = evalRunValuesOf(contextOf(DESK), "schedule", plan);

    expect(values).toStrictEqual({
      application: DESK,
      mode: "stability",
      all: true,
      "max-tokens": "900000",
    });
  });

  it("a pull request that selects what changed, with no base, is refused saying which command and what to give", () => {
    const plan = evalPlanOf(
      policyOf("pull-request", "{ maxTokens: 900000, suites: affected }"),
      "pull-request",
    );

    let failure: unknown;
    try {
      evalRunValuesOf(contextOf(DESK), "pull-request", plan);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ kind: "usage", code: "usage.option-missing" });
    expect((failure as CliError).message).toContain("see agboss help gate run");
    expect((failure as CliError).message).toContain(
      "gates.pull-request.eval.suites: affected needs --base <ref>",
    );
  });

  it("a protected ref selects what changed against nothing: it runs whole, so it needs no base", () => {
    const plan = evalPlanOf(
      policyOf("protected", "{ maxTokens: 900000, suites: affected }"),
      "protected",
    );

    expect(evalRunValuesOf(contextOf(DESK), "protected", plan)).toMatchObject({ affected: "" });
  });

  it("the context the run is in has its own command and no verb", () => {
    const plan = evalPlanOf(policyOf("schedule", "{ maxTokens: 900000 }"), "schedule");

    const run = runContextOf(contextOf(DESK), "schedule", plan);

    expect(run.command).toBe("eval run");
    expect(run.positionals).toEqual([]);
    expect(run.values).toMatchObject({ all: true });
  });
});

describe("what the run's result is read for", () => {
  it("the suites it ran and the ones it left out, by name; none for a result that says none", () => {
    expect(reportsOf({})).toEqual([]);
    expect(reportsOf({ result: {} })).toEqual([]);
    expect(reportsOf({ result: { suites: [{ suite: "a" }] } })).toEqual([{ suite: "a" }]);
    expect(skippedOf({})).toEqual([]);
    expect(skippedOf({ result: {} })).toEqual([]);
    expect(skippedOf({ result: { skipped: [{ suite: "b" }, { suite: "c" }] } })).toEqual([
      "b",
      "c",
    ]);
  });
});

describe("what the stage says and sums up", () => {
  it("says which suites run and how: every one, or the ones named", async () => {
    const all = contextOf(DESK);
    const named = contextOf(DESK);

    await evalStage(
      all,
      "pull-request",
      policyOf("pull-request", "{ maxTokens: 900000, mode: stability }"),
    );
    await evalStage(
      named,
      "schedule",
      policyOf("schedule", "{ maxTokens: 900000, suites: [steady-eval-suite, second-eval-suite] }"),
    );

    expect(all.said).toContain("running the eval: all (stability)");
    expect(named.said).toContain(
      "running the eval: steady-eval-suite, second-eval-suite (stability)",
    );
  });

  it("sums what the suites spent and keeps the limits it was given, and only those", async () => {
    const limited = await evalStage(
      contextOf(DESK),
      "pull-request",
      policyOf("pull-request", "{ maxSpend: 5 USD, maxTokens: 900000 }"),
    );
    const tokensOnly = await evalStage(
      contextOf(DESK),
      "pull-request",
      policyOf("pull-request", "{ maxTokens: 900000 }"),
    );

    expect(limited.summary?.limits).toStrictEqual({ maxSpendUsd: 5, maxTokens: 900000 });
    expect(tokensOnly.summary?.limits).toStrictEqual({ maxTokens: 900000 });
    expect(limited.summary?.spentUsd).toBeGreaterThan(0);
    expect(limited.summary?.skipped).toEqual([]);
    expect(limited.summary?.suites).toEqual(["second-eval-suite", "steady-eval-suite"]);
  });

  it("carries what the run warned of", async () => {
    const stage = await evalStage(
      contextOf(DESK),
      "pull-request",
      policyOf("pull-request", "{ maxTokens: 900000 }"),
    );

    expect(stage.warnings.join("\n")).toContain("in-memory cost ledger");
  });

  it("a stage that stops before it runs carries no warning, and the words of the refusal", async () => {
    const naming = await evalStage(
      contextOf(DESK),
      "pull-request",
      policyOf("pull-request", "{ maxTokens: 900000, suites: [renamed-eval-suite] }"),
    );
    const empty = await evalStage(
      contextOf(EMPTY),
      "pull-request",
      policyOf("pull-request", "{ maxTokens: 900000 }"),
    );

    const several = await evalStage(
      contextOf(DESK),
      "pull-request",
      policyOf(
        "pull-request",
        "{ maxTokens: 900000, suites: [steady-eval-suite, gone-a, gone-b] }",
      ),
    );

    expect(naming.stop?.failure).toMatchObject({ kind: "gate", code: "gates.invalid" });
    expect(empty.stop?.failure).toMatchObject({ kind: "gate", code: "gates.invalid" });
    expect(several.stop?.failure.message).toBe(
      "gates.pull-request.eval.suites names gone-a, gone-b, which the application has no eval suite of",
    );
    expect(naming.stop?.failure.message).toBe(
      "gates.pull-request.eval.suites names renamed-eval-suite, which the application has no eval suite of",
    );
    expect(naming.warnings).toStrictEqual([]);
    expect(empty.stop?.failure.message).toBe(
      "gates.pull-request asks for the eval stage and the application has no eval suite to run",
    );
    expect(empty.report.exitCode).toBe(7);
  });

  it("an error that is no refusal is not turned into one: it is a bug, and it stops the run", async () => {
    const broken: HoldoutStage = {
      admit: () => {
        throw new TypeError("a bug");
      },
      run: () => undefined,
    };

    await expect(
      evalStage(
        contextOf(DESK),
        "schedule",
        policyOf("schedule", "{ holdout: true, maxSpend: 1 USD, maxTokens: 1000 }"),
        broken,
      ),
    ).rejects.toThrow("a bug");
  });
});

describe("withEval: the stage's part of gate run's outcome", () => {
  const stage = (over: Partial<EvalStage> = {}): EvalStage =>
    asFixture<EvalStage>({
      report: { stage: "eval", status: "passed", exitCode: 0 },
      warnings: [],
      ...over,
    });

  it("adds the summary and the drift when there are some, and no key when there are none", () => {
    const summary = { mode: "stability", suites: [], skipped: [], spentUsd: 0, limits: {} };
    const drift = [{ suite: "a" }];

    const bare = withEval({ result: { trigger: "x" } }, stage());
    const empty = withEval({ result: { trigger: "x" } }, stage({ drift: [] }));
    const full = withEval(
      { result: { trigger: "x" } },
      stage({
        summary: asFixture<EvalSummary>(summary),
        drift: asFixture<readonly SuiteDrift[]>(drift),
      }),
    );

    expect(bare.result).toStrictEqual({ trigger: "x" });
    expect(empty.result).toStrictEqual({ trigger: "x" });
    expect(full.result).toStrictEqual({ trigger: "x", eval: summary, drift });
  });

  it("puts the stage's warnings after the outcome's, or alone when it had none", () => {
    expect(withEval({ result: {}, warnings: ["a"] }, stage({ warnings: ["b"] })).warnings).toEqual([
      "a",
      "b",
    ]);
    expect(withEval({ result: {} }, stage({ warnings: ["b"] })).warnings).toEqual(["b"]);
  });
});
