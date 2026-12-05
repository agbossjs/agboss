/**
 * #1464, #864, #1468: the corners of the eval stage's own code that the other tests of it pass through — the exact shape of the
 * plan, each refusal's words, the defaults a policy leaves, the seam's answers and the limits the hidden run is left.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalRunReport } from "@agboss/core/eval";
import { JudgeGateTrigger } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { holdoutUnavailable, NO_HOLDOUT } from "../../src/cli/gate-eval-holdout.js";
import { asksEval, evalPlanOf } from "../../src/cli/gate-eval-plan.js";
import { remainingOf } from "../../src/cli/gate-eval-remaining.js";
import { pendingStagesOf } from "../../src/cli/gate-pending.js";
import { readGatesPolicy, type GatesPolicy, type Trigger } from "../../src/cli/gates-policy.js";

const policyOf = (yaml: string): GatesPolicy => {
  const root = mkdtempSync(join(tmpdir(), "agboss-gate-eval-kill-"));
  writeFileSync(join(root, "gates.yaml"), yaml);
  const policy = readGatesPolicy(root);
  if (policy === undefined) throw new Error("no policy");
  return policy;
};
const lineOf = (trigger: Trigger, line: string, project = ""): GatesPolicy =>
  policyOf(`${project}\ngates:\n  ${trigger}:\n    eval: ${line}\n`);
const refusal = (policy: GatesPolicy, trigger: Trigger): CliError => {
  try {
    evalPlanOf(policy, trigger);
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("accepted");
};

describe("whether the trigger asks for the stage", () => {
  it("is false for a policy with no gates, or no gate for the trigger, or none with an eval line", () => {
    expect(asksEval({}, "release")).toBe(false);
    expect(asksEval({ gates: {} }, "release")).toBe(false);
    expect(asksEval({ gates: { release: {} } }, "release")).toBe(false);
    expect(asksEval({ gates: { release: { eval: {} } } }, "release")).toBe(true);
  });

  it("a plan of a trigger that asks nothing is refused with the words, whatever the policy lacks", () => {
    for (const policy of [{}, { gates: {} }, { gates: { release: {} } }]) {
      const failure = refusal(policy, "release");

      expect(failure).toMatchObject({ kind: "gate", code: "gates.invalid" });
      expect(failure.message).toContain("gates.release asks for no eval stage");
    }
  });
});

describe("the plan is exactly what the policy says", () => {
  it("has no key a policy did not give: no spend limit, no holdout, no drift line", () => {
    expect(evalPlanOf(lineOf("pull-request", "{ maxTokens: 5 }"), "pull-request")).toStrictEqual({
      mode: "fast-gate",
      selection: "all",
      maxTokens: 5,
      judge: JudgeGateTrigger.PullRequest,
      replayTtlMs: undefined,
    });
  });

  it("carries the limits, the drift line and the hidden set's ask it was given, and nothing else", () => {
    const plan = evalPlanOf(
      lineOf("schedule", "{ maxTokens: 9, maxSpend: 3 USD, holdout: true, driftMinSamples: 7 }"),
      "schedule",
    );

    expect(plan).toStrictEqual({
      mode: "stability",
      selection: "all",
      maxSpendUsd: 3,
      maxTokens: 9,
      judge: JudgeGateTrigger.Schedule,
      holdout: { trigger: "schedule", isRun: true },
      driftMinSamples: 7,
      replayTtlMs: 0,
    });
  });
});

describe("each refusal says what is wrong", () => {
  it("a list of suites with an empty name, among others, names no suite", () => {
    const failure = refusal(
      lineOf("protected", '{ maxTokens: 9, suites: ["a", ""] }'),
      "protected",
    );

    expect(failure.message).toContain("gates.protected.eval.suites names no suite");
    expect(failure.message).toContain("a gate that runs nothing is no gate");
  });

  it("the replay cache asked for where it is forbidden", () => {
    const failure = refusal(lineOf("release", "{ maxTokens: 9, replayCache: true }"), "release");

    expect(failure.message).toContain("gates.release.eval asks for the replay cache");
    expect(failure.message).toContain("replay nothing (replayCache: false)");
  });

  it("a duration that is no duration names its line: on a forbidden trigger, on an allowed one, in the project's lines, on the hidden set's age", () => {
    const named = (policy: GatesPolicy, trigger: Trigger): string =>
      refusal(policy, trigger).message;

    expect(
      named(lineOf("release", "{ maxTokens: 9, replayCacheTtl: 500ms }"), "release"),
    ).toContain("replayCacheTtl is not a duration");
    expect(
      named(lineOf("pull-request", "{ maxTokens: 9, replayCacheTtl: 500ms }"), "pull-request"),
    ).toContain("replayCacheTtl is not a duration");
    expect(
      named(
        lineOf("pull-request", "{}", "eval: { maxTokens: 9, replayCacheTtl: 500ms }"),
        "pull-request",
      ),
    ).toContain("replayCacheTtl is not a duration");
    expect(
      named(lineOf("protected", "{ maxTokens: 9, holdoutMaxAge: 500ms }"), "protected"),
    ).toContain("holdoutMaxAge is not a duration");
  });
});

describe("the stages not run yet", () => {
  it("is the attest of a trigger that lists profiles where the policy declares no build, and nothing else", () => {
    const attests = (build: string): GatesPolicy =>
      policyOf(`${build}\ngates:\n  release:\n    attest: [prod]\n`);

    expect(pendingStagesOf(attests(""), "release")).toEqual(["attest"]);
    expect(
      pendingStagesOf(attests("build: { command: x, outputDirectory: dist }"), "release"),
    ).toEqual([]);
    expect(pendingStagesOf({}, "release")).toEqual([]);
    expect(pendingStagesOf({ gates: {} }, "release")).toEqual([]);
    expect(pendingStagesOf(policyOf("gates:\n  release: {}\n"), "release")).toEqual([]);
  });
});

describe("the seam of the hidden set when no store is wired", () => {
  const ask = { trigger: "release", isRun: true } as const;

  it("refuses with the code, the kind and the words of the line the policy has", () => {
    const refused = holdoutUnavailable(ask);

    expect(refused).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    expect(refused.message).toContain(
      "gates.release.eval asks for the holdout set (holdout: true)",
    );
    expect(refused.message).toContain("no holdout store is wired into this gate");
    expect(holdoutUnavailable({ trigger: "protected", isRun: false }).message).toContain(
      "gates.protected.eval asks for the holdout set (holdoutMaxAge)",
    );
  });

  it("answers both steps with that refusal, never with nothing", async () => {
    const context = asFixture<CommandContext>({});

    expect(await NO_HOLDOUT.admit(context, ask)).toMatchObject({
      code: "eval.holdout-unavailable",
    });
    expect(await NO_HOLDOUT.run(context, ask, [])).toMatchObject({
      code: "eval.holdout-unavailable",
    });
  });
});

describe("the limits the hidden run is left", () => {
  it("count a report that carries no budget as nothing spent", () => {
    const plan = evalPlanOf(lineOf("schedule", "{ maxSpend: 4 USD, maxTokens: 40 }"), "schedule");
    const context = asFixture<CommandContext>({ values: {} });
    const reports = [
      asFixture<EvalRunReport>({}),
      asFixture<EvalRunReport>({ budget: { spentUsd: 1, spentTokens: 10 } }),
    ];

    expect(remainingOf(context, plan, reports).values).toMatchObject({
      "max-spend": "3",
      "max-tokens": "30",
    });
    expect(remainingOf(context, plan, [asFixture<EvalRunReport>({})]).values).toMatchObject({
      "max-spend": "4",
      "max-tokens": "40",
    });
  });
});
