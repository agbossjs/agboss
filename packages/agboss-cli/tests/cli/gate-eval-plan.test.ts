/**
 * #1464, #864 (decision 127): what the policy asks of the eval stage of `gate run` — read once, before a suite is loaded
 * or a model is called. A policy that cannot be honoured exactly is `gates.invalid` (exit 7): never a stage that
 * quietly runs less than it names.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JudgeGateTrigger } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { asksEval, evalPlanOf } from "../../src/cli/gate-eval-plan.js";
import { readGatesPolicy, type Trigger } from "../../src/cli/gates-policy.js";

/** The policy of a file with the given text. */
function policyOf(yaml: string) {
  const root = mkdtempSync(join(tmpdir(), "agboss-gate-eval-plan-"));
  writeFileSync(join(root, "gates.yaml"), yaml);
  const policy = readGatesPolicy(root);
  if (policy === undefined) throw new Error("no policy");
  return policy;
}

/** An eval line with the one limit every stage needs. */
const LIMITED = "{ maxTokens: 1000 }";

const evalOf = (trigger: Trigger, line: string, project = "") =>
  policyOf(`${project}\ngates:\n  ${trigger}:\n    eval: ${line}\n`);

/** The failure `evalPlanOf` comes to. */
function refusal(trigger: Trigger, line: string, project = ""): CliError {
  try {
    evalPlanOf(evalOf(trigger, line, project), trigger);
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("the plan was accepted");
}

describe("#864: the eval stage's plan", () => {
  it("asks for the stage only where the trigger declares an eval line", () => {
    const policy = policyOf(
      "eval: { judgeGateTtl: 24h }\ngates:\n  pull-request: {}\n  protected:\n    eval: {}\n",
    );

    expect(asksEval(policy, "pull-request")).toBe(false);
    expect(asksEval(policy, "protected")).toBe(true);
    expect(asksEval(policy, "release")).toBe(false);
  });

  it("is the policy's mode, suites and limits, and the gate's own trigger for the Judge Gate", () => {
    const plan = evalPlanOf(
      evalOf(
        "pull-request",
        "{ mode: fast-gate, suites: affected, maxSpend: 2.5 USD, maxTokens: 400000 }",
      ),
      "pull-request",
    );

    expect(plan).toEqual({
      mode: "fast-gate",
      selection: "affected",
      maxSpendUsd: 2.5,
      maxTokens: 400000,
      judge: JudgeGateTrigger.PullRequest,
      replayTtlMs: undefined, // the policy says nothing: a pull request replays an attested cache for 24 hours
    });
  });

  it("passes driftMinSamples (#866) to the plan, and refuses one under 5 or no whole number like the suite's own option", () => {
    expect(
      evalPlanOf(evalOf("schedule", "{ maxTokens: 9, driftMinSamples: 12 }"), "schedule")
        .driftMinSamples,
    ).toBe(12);
    expect(evalPlanOf(evalOf("schedule", LIMITED), "schedule")).not.toHaveProperty(
      "driftMinSamples",
    );
    for (const bad of ["4", "0", "5.5", "many"])
      expect(() => evalOf("schedule", `{ driftMinSamples: ${bad} }`)).toThrow();
  });

  it("measures (stability) wherever the policy names no mode but a pull request, and runs every suite", () => {
    const modes = (["pull-request", "protected", "release", "schedule"] as const).map(
      (trigger) => evalPlanOf(evalOf(trigger, LIMITED), trigger).mode,
    );

    expect(modes).toEqual(["fast-gate", "stability", "stability", "stability"]);
    expect(evalPlanOf(evalOf("protected", LIMITED), "protected").selection).toBe("all");
  });

  it("the Judge Gate is asked as the gate that runs, never as a person's local run", () => {
    const judges = (["pull-request", "protected", "release", "schedule"] as const).map(
      (trigger) => evalPlanOf(evalOf(trigger, LIMITED), trigger).judge,
    );

    expect(judges).toEqual([
      JudgeGateTrigger.PullRequest,
      JudgeGateTrigger.Protected,
      JudgeGateTrigger.Release,
      JudgeGateTrigger.Schedule,
    ]);
    expect(judges).not.toContain(JudgeGateTrigger.Local);
  });

  it("names its suites once", () => {
    const plan = evalPlanOf(
      evalOf("schedule", "{ maxTokens: 9, suites: [desk-eval-suite, desk-eval-suite, other] }"),
      "schedule",
    );

    expect(plan.selection).toEqual(["desk-eval-suite", "other"]);
  });
});

describe("#864: a policy that cannot be honoured exactly is gates.invalid", () => {
  it("a list of suites that names none runs nothing: refused", () => {
    for (const line of ["{ maxTokens: 9, suites: [] }", '{ maxTokens: 9, suites: [""] }']) {
      expect(refusal("protected", line)).toMatchObject({ kind: "gate", code: "gates.invalid" });
    }
  });

  it("a limit in spend without its twin in tokens is refused: an unpriced provider never reaches it", () => {
    const failure = refusal("pull-request", "{ maxSpend: 2 USD }");

    expect(failure).toMatchObject({ kind: "gate", code: "gates.invalid" });
    expect(failure.message).toBe(
      "gates.pull-request.eval.maxSpend has no maxTokens beside it: an unpriced provider never reaches a limit in spend",
    );
  });

  it("a stage with no limit in tokens, its own or the project's, is refused: no hidden default, no unbudgeted run (decision 137)", () => {
    for (const trigger of ["pull-request", "protected", "release", "schedule"] as const) {
      const failure = refusal(trigger, "{}");
      expect(failure).toMatchObject({ kind: "gate", code: "gates.invalid" });
      expect(failure.message).toBe(
        `gates.${trigger}.eval has no maxTokens (its own or the project's eval.maxTokens): a gate that runs models stops at a limit, and none is assumed`,
      );
    }
    expect(refusal("protected", "{ mode: stability }")).toMatchObject({ code: "gates.invalid" });
  });

  it("the project's eval.maxTokens is the limit of a stage that names none; the stage's own wins", () => {
    expect(
      evalPlanOf(evalOf("protected", "{}", "eval: { maxTokens: 777 }"), "protected").maxTokens,
    ).toBe(777);
    expect(
      evalPlanOf(evalOf("protected", "{ maxTokens: 5 }", "eval: { maxTokens: 777 }"), "protected")
        .maxTokens,
    ).toBe(5);
    expect(
      evalPlanOf(
        evalOf("protected", "{ maxSpend: 1 USD }", "eval: { maxTokens: 777 }"),
        "protected",
      ),
    ).toMatchObject({ maxSpendUsd: 1, maxTokens: 777 });
  });

  it("a limit in tokens alone is a limit", () => {
    expect(evalPlanOf(evalOf("pull-request", "{ maxTokens: 10 }"), "pull-request")).toMatchObject({
      maxTokens: 10,
    });
  });

  it("asks nothing of replay on a schedule, a release, a model switch or a holdout run: forced off, and asking for it is refused", () => {
    for (const trigger of ["schedule", "release", "model-switch"] as const) {
      expect(
        evalPlanOf(evalOf(trigger, LIMITED, "eval: { replayCacheTtl: 7d }"), trigger).replayTtlMs,
      ).toBe(0);
      expect(refusal(trigger, "{ maxTokens: 9, replayCache: true }")).toMatchObject({
        code: "gates.invalid",
      });
      expect(refusal(trigger, "{ maxTokens: 9, replayCacheTtl: 1h }")).toMatchObject({
        code: "gates.invalid",
      });
    }
    expect(
      refusal("protected", "{ maxTokens: 9, holdout: true, replayCacheTtl: 1d }"),
    ).toMatchObject({
      code: "gates.invalid",
    });
  });

  it("replay is the policy's on a pull request and a protected ref: the trigger's line over the project's, off with replayCache: false", () => {
    const project = "eval: { maxTokens: 9, replayCacheTtl: 7d }";

    expect(evalPlanOf(evalOf("pull-request", "{}", project), "pull-request").replayTtlMs).toBe(
      7 * 24 * 3600 * 1000,
    );
    expect(
      evalPlanOf(evalOf("protected", "{ replayCacheTtl: 0 }", project), "protected").replayTtlMs,
    ).toBe(0);
    expect(
      evalPlanOf(evalOf("pull-request", "{ replayCache: false }", project), "pull-request")
        .replayTtlMs,
    ).toBe(0);
  });

  it("a duration the gate cannot read is refused, naming the line and never the value: 500ms is no duration of the gate", () => {
    for (const line of [
      "{ maxTokens: 9, holdoutMaxAge: 500ms }",
      "{ maxTokens: 9, replayCacheTtl: 500ms }",
    ]) {
      const failure = refusal("protected", line);

      expect(failure).toMatchObject({ kind: "gate", code: "gates.invalid" });
      expect(failure.message).toContain("is not a duration");
      expect(failure.message).not.toContain("500ms");
    }
  });

  it("asks for the holdout as the policy says: its run, its age, in ms", () => {
    expect(
      evalPlanOf(evalOf("release", "{ maxTokens: 9, holdout: true }"), "release").holdout,
    ).toEqual({
      trigger: "release",
      isRun: true,
    });
    expect(
      evalPlanOf(evalOf("protected", "{ maxTokens: 9, holdoutMaxAge: 30d }"), "protected").holdout,
    ).toEqual({
      trigger: "protected",
      isRun: false,
      maxAgeMs: 30 * 24 * 3600 * 1000,
    });
    expect(evalPlanOf(evalOf("protected", LIMITED), "protected").holdout).toBeUndefined();
  });
});
