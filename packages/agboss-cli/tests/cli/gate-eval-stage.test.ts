/**
 * #1464, #864, #1468: the eval stage's own seams — the options of the run it builds (no flag that weakens a gate is
 * ever in them) and the holdout seam a store plugs into (asked before any model is called, run after the visible
 * suites passed, every answer it does not give a refusal).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EvalRunReport } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { agboss } from "./agboss.js";
import { CliError } from "../../src/cli/errors.js";
import type { HoldoutStage } from "../../src/cli/gate-eval-holdout.js";
import { remainingOf } from "../../src/cli/gate-eval-remaining.js";
import { evalPlanOf } from "../../src/cli/gate-eval-plan.js";
import { evalRunValuesOf } from "../../src/cli/gate-eval-run.js";
import { evalStage, withEval } from "../../src/cli/gate-eval-stage.js";
import { readGatesPolicy, type GatesPolicy, type Trigger } from "../../src/cli/gates-policy.js";

const APPLICATION = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;

function policyOf(trigger: Trigger, line: string): { policy: GatesPolicy; cwd: string } {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-gate-eval-stage-"));
  writeFileSync(join(cwd, "gates.yaml"), `gates:\n  ${trigger}:\n    eval: ${line}\n`);
  const policy = readGatesPolicy(cwd);
  if (policy === undefined) throw new Error("no policy");
  return { policy, cwd };
}

function contextOf(
  cwd: string,
  values: CommandContext["values"],
): CommandContext & { readonly said: string[] } {
  const said: string[] = [];
  return {
    command: "gate run",
    values: { application: APPLICATION, ...values },
    positionals: ["run", "schedule"],
    json: false,
    io: {
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: {},
      cwd,
      stdinIsTTY: true,
      registerTypeScript: false,
    },
    say: (line) => said.push(line),
    warn: (line) => said.push(line),
    said,
  };
}

const SCHEDULE = "{ holdout: true, maxSpend: 1 USD, maxTokens: 1000000 }";

describe("#864: the options of the run the stage builds", () => {
  it("are the plan's and where the project is: never a flag that weakens a gate, whatever the command line carried", () => {
    const { policy, cwd } = policyOf(
      "schedule",
      "{ mode: stability, maxSpend: 2 USD, maxTokens: 9 }",
    );
    const context = contextOf(cwd, {
      project: "p",
      base: "origin/main",
      profile: "prod",
      "attest-key": "key",
      "no-baseline": true,
      "skip-judge-gate": true,
      "save-baseline": "",
      trigger: "local",
      chaos: "1",
    });

    const values = evalRunValuesOf(context, "schedule", evalPlanOf(policy, "schedule"));

    expect(values).toEqual({
      application: APPLICATION,
      project: "p",
      base: "origin/main",
      profile: "prod",
      mode: "stability",
      all: true,
      "max-spend": "2",
      "max-tokens": "9",
    });
  });

  it("select what changed against the base branch's baselines on a pull request; without a base the stage refuses", () => {
    const { policy, cwd } = policyOf("pull-request", "{ maxTokens: 900000, suites: affected }");
    const plan = evalPlanOf(policy, "pull-request");

    expect(
      evalRunValuesOf(contextOf(cwd, { base: "origin/main" }), "pull-request", plan),
    ).toMatchObject({
      affected: "origin/main",
    });
    expect(() => evalRunValuesOf(contextOf(cwd, {}), "pull-request", plan)).toThrow(
      /needs --base/u,
    );
  });
});

describe("#1468: the holdout seam", () => {
  it("is asked before any model is called: a refusal there runs no suite", async () => {
    const { policy, cwd } = policyOf("schedule", SCHEDULE);
    const context = contextOf(cwd, {});
    const seen: string[] = [];
    const holdout: HoldoutStage = {
      admit: () => {
        seen.push("admit");
        return new CliError("eval-blocked", "eval.holdout-unavailable", "no store");
      },
      run: () => {
        seen.push("run");
        return undefined;
      },
    };

    const stage = await evalStage(context, "schedule", policy, holdout);

    expect(seen).toEqual(["admit"]);
    expect(stage.report).toEqual({ stage: "eval", status: "failed", exitCode: 8 });
    // no model was called: the period ledger (#726) settles the run at $0
    expect(stage.spent).toEqual({ usd: 0, tokens: 0 });
    expect(context.said.join("\n")).not.toContain("lookup-workflow");
  });

  it("runs after the visible suites passed, with their reports; its refusal is the stage's failure, with its own layer's exit code", async () => {
    const { policy, cwd } = policyOf("schedule", SCHEDULE);
    const context = contextOf(cwd, {});
    let visible: readonly { suite: string }[] = [];
    const holdout: HoldoutStage = {
      admit: () => undefined,
      run: (_context, _ask, reports) => {
        visible = reports;
        return new CliError("quality", "eval.holdout-gap", "gap");
      },
    };

    const stage = await evalStage(context, "schedule", policy, holdout);

    expect(visible.map((one) => one.suite)).toEqual(["second-eval-suite", "steady-eval-suite"]);
    expect(stage.report).toEqual({ stage: "eval", status: "failed", exitCode: 5 });
    expect(stage.stop?.failedStage).toBe("eval");
  });

  it("a hidden set that is reachable and holds passes the stage", async () => {
    const { policy, cwd } = policyOf("schedule", SCHEDULE);
    const holdout: HoldoutStage = { admit: () => undefined, run: () => undefined };

    const stage = await evalStage(contextOf(cwd, {}), "schedule", policy, holdout);

    expect(stage.report.status).toBe("passed");
    expect(stage.summary?.suites).toEqual(["second-eval-suite", "steady-eval-suite"]);
  });

  it("a gap keeps its finding for the verdict summary: the code, the suite and the rates, with each suite's cases by name (#1629)", async () => {
    const { policy, cwd } = policyOf("schedule", SCHEDULE);
    const holdout: HoldoutStage = {
      admit: () => undefined,
      run: () =>
        new CliError("quality", "eval.holdout-gap", "gap on HIDDEN_CASE_ID_994", {
          details: { suite: "steady-eval-suite", gap: 0.4, holdoutMaxGap: 0.1, cases: ["HIDDEN"] },
        }),
    };

    const stage = await evalStage(contextOf(cwd, {}), "schedule", policy, holdout);
    const outcome = withEval({ result: { trigger: "schedule" } }, stage);

    expect(stage.result).toEqual({
      holdout: {
        code: "eval.holdout-gap",
        suite: "steady-eval-suite",
        gap: 0.4,
        holdoutMaxGap: 0.1,
      },
    });
    expect(stage.verdicts?.map((one) => one.suite)).toEqual([
      "second-eval-suite",
      "steady-eval-suite",
    ]);
    expect(outcome.result).toMatchObject({
      holdout: { code: "eval.holdout-gap" },
      evalVerdicts: [{ suite: "second-eval-suite" }, { suite: "steady-eval-suite" }],
    });
    expect(JSON.stringify(outcome.result)).not.toContain("HIDDEN");
  });

  it("a pass keeps each suite's totals as well (#1629)", async () => {
    const { policy, cwd } = policyOf("schedule", SCHEDULE);
    const holdout: HoldoutStage = { admit: () => undefined, run: () => undefined };

    const stage = await evalStage(contextOf(cwd, {}), "schedule", policy, holdout);

    expect(stage.verdicts).toHaveLength(2);
    for (const one of stage.verdicts ?? [])
      expect(one).toMatchObject({ failedCases: [], passedCases: one.totalCases });
    expect(withEval({ result: {} }, stage).result).toHaveProperty("evalVerdicts");
    expect(withEval({ result: {} }, { ...stage, verdicts: [] }).result).not.toHaveProperty(
      "evalVerdicts",
    );
    expect(withEval({ result: {} }, { ...stage, verdicts: undefined }).result).not.toHaveProperty(
      "evalVerdicts",
    );
  });

  it("a visible suite that failed never reaches the hidden set", async () => {
    const { policy, cwd } = policyOf(
      "schedule",
      "{ holdout: true, maxSpend: 0 USD, maxTokens: 1 }",
    );
    let isRun = false;
    const holdout: HoldoutStage = {
      admit: () => undefined,
      run: () => {
        isRun = true;
        return undefined;
      },
    };

    const stage = await evalStage(contextOf(cwd, {}), "schedule", policy, holdout);

    expect(stage.report).toEqual({ stage: "eval", status: "failed", exitCode: 8 });
    expect(isRun).toBe(false);
  });
});

describe("#864: a baseline gates the stage, a regression is exit 5", () => {
  it("the suites' baselines in the project gate the run: a case that got worse past its tolerance fails the stage with 5", async () => {
    // (`gate run` itself asks a project that has a baseline for its signers' registry first: the stage is reached directly)
    const { policy, cwd } = policyOf("pull-request", "{ mode: fast-gate, maxTokens: 900000 }");
    const saved = await agboss(
      ["eval", "run", "--application", APPLICATION, "--all", "--save-baseline"],
      cwd,
    );
    expect(saved.code, saved.stderr).toBe(0);
    const file = join(cwd, "eval-suites/baselines/steady-eval-suite.baseline.json");
    const untouched = await evalStage(contextOf(cwd, {}), "pull-request", policy);
    expect(untouched.stop?.failure.message ?? "passed").toBe("passed");
    // the baseline claims every run of every case took 100 tokens: the suite allows half as much again (its Pareto budget)
    const baseline = JSON.parse(readFileSync(file, "utf8")) as {
      sections: Record<
        string,
        {
          cases: { metrics: { tokens: number } }[];
          anchor: Record<string, { tokens: number }>;
        }
      >;
    };
    for (const section of Object.values(baseline.sections)) {
      for (const one of section.cases) one.metrics.tokens = 100;
      for (const one of Object.values(section.anchor)) one.tokens = 100;
    }
    writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);

    const stage = await evalStage(contextOf(cwd, {}), "pull-request", policy);

    expect(stage.report).toEqual({ stage: "eval", status: "failed", exitCode: 5 });
  });
});

describe("#1468: the limits the hidden run is left", () => {
  const spent = (spentUsd: number, spentTokens: number) =>
    asFixture<EvalRunReport>({ budget: { spentUsd, spentTokens } });
  const plan = (line: string) => {
    const { policy } = policyOf("schedule", line);
    return evalPlanOf(policy, "schedule");
  };

  it("are the stage's limits less what the visible suites spent together (one meter: the most any report shows), the mode of the plan", () => {
    const context = contextOf(".", { "holdout-store": "s", "max-spend": "99" });

    const left = remainingOf(
      context,
      plan("{ mode: stability, maxSpend: 5 USD, maxTokens: 1000 }"),
      [spent(1.5, 300), spent(2, 400)],
    );

    expect(left.values).toMatchObject({
      "holdout-store": "s",
      mode: "stability",
      "max-spend": "3",
      "max-tokens": "600",
    });
  });

  it("are none once spent: never below 0, and a limit the plan does not have is not made up", () => {
    const context = contextOf(".", {});

    const out = remainingOf(context, plan("{ maxSpend: 1 USD, maxTokens: 10 }"), [spent(4, 90)]);
    const none = remainingOf(context, plan("{ maxTokens: 100 }"), [spent(4, 90)]);
    const noReports = remainingOf(context, plan("{ maxTokens: 10 }"), []);

    expect(out.values).toMatchObject({ "max-spend": "0", "max-tokens": "0" });
    expect(none.values).not.toHaveProperty("max-spend");
    expect(none.values).toMatchObject({ "max-tokens": "10" });
    expect(noReports.values).toMatchObject({ "max-tokens": "10" });
  });
});

describe("#867, decision 130: eval.noBlindNodes at the end of the stage", () => {
  const LINE = "{ mode: fast-gate, maxTokens: 900000 }";
  const withNoBlind = (cwd: string, extra: string): GatesPolicy => {
    writeFileSync(join(cwd, "gates.yaml"), `gates:\n  pull-request:\n    eval: ${LINE}\n${extra}`);
    const policy = readGatesPolicy(cwd);
    if (policy === undefined) throw new Error("no policy");
    return policy;
  };

  const baselined = async (cwd: string): Promise<void> => {
    const saved = await agboss(
      ["eval", "run", "--application", APPLICATION, "--all", "--save-baseline"],
      cwd,
    );
    expect(saved.code, saved.stderr).toBe(0);
  };

  it("on Day 0 the stage's own fresh reports verify the node: the old baselines do not decide", async () => {
    const { cwd } = policyOf("pull-request", LINE);
    const policy = withNoBlind(cwd, "eval:\n  noBlindNodes: true\n");

    const stage = await evalStage(contextOf(cwd, {}), "pull-request", policy);

    expect(stage.report).toEqual({ stage: "eval", status: "passed", exitCode: 0 });
  });

  it("after the first baseline an unsigned case verifies nothing: [eval.blind-nodes], exit 7, once the suites passed", async () => {
    const { cwd } = policyOf("pull-request", LINE);
    await baselined(cwd);
    const policy = withNoBlind(cwd, "eval:\n  noBlindNodes: true\n");
    const context = contextOf(cwd, {});

    const stage = await evalStage(context, "pull-request", policy);

    expect(stage.report).toEqual({ stage: "eval", status: "failed", exitCode: 7 });
    expect(stage.stop?.failure.code).toBe("eval.blind-nodes");
    expect(stage.stop?.failedStage).toBe("eval");
    expect(context.said.join("\n")).toContain("eval.blind-nodes");
  });

  it("is off unless asked, and a trigger's own line wins over the project's", async () => {
    const { cwd } = policyOf("pull-request", LINE);
    await baselined(cwd);
    const off = await evalStage(contextOf(cwd, {}), "pull-request", withNoBlind(cwd, ""));
    expect(off.report.status).toBe("passed");

    writeFileSync(
      join(cwd, "gates.yaml"),
      "gates:\n  pull-request:\n    eval: { mode: fast-gate, maxTokens: 900000, noBlindNodes: false }\neval:\n  noBlindNodes: true\n",
    );
    const policy = readGatesPolicy(cwd);
    if (policy === undefined) throw new Error("no policy");
    const stage = await evalStage(contextOf(cwd, {}), "pull-request", policy);
    expect(stage.report.status).toBe("passed");
  });
});
