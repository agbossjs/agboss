/**
 * #864: the rules of what a suite says of its gate — tiers, slices, tolerance, Pareto budgets, the noise floor.
 */
import { describe, expect, it } from "vitest";
import { evalCase, turn, EvalTier } from "../../src/eval/index.js";
import { policyViolations } from "../../src/eval/suite/policy-rules.js";
import type { EvalSuiteMeta } from "../../src/eval/suite/eval-suite.decorator.js";
import { EvalCascade } from "../../src/eval/suite/checks.js";

const meta = (over: Partial<EvalSuiteMeta> = {}): EvalSuiteMeta => ({
  name: "desk-eval-suite",
  cascade: EvalCascade.StopAtFirstFailure,
  judges: [],
  cases: [evalCase({ name: "a", turns: [turn({ region: "eu" })] })],
  ...over,
});

const codes = (over: Partial<EvalSuiteMeta>): string[] =>
  policyViolations(meta(over)).map((one) => one.code);

describe("#864: policy rules", () => {
  it("a suite that says nothing of its gate has no violation", () => {
    expect(codes({})).toEqual([]);
  });

  it("a tier is core or full", () => {
    expect(
      codes({ cases: [evalCase({ name: "a", turns: [turn({})], tier: EvalTier.Full })] }),
    ).toEqual([]);
    expect(
      codes({
        cases: [
          evalCase({ name: "a", turns: [turn({})], tier: JSON.parse('"nightly"') as EvalTier }),
        ],
      }),
    ).toEqual(["eval.tier-invalid"]);
  });

  it("a slice has a word for a dimension and a path of input., tenant. or execution. a case has a value at", () => {
    expect(codes({ slices: { region: "input.region" } })).toEqual([]);
    expect(codes({ slices: { "bad dim": "input.region" } })).toEqual(["eval.slice-invalid"]);
    expect(codes({ slices: { region: "region" as never } })).toEqual(["eval.slice-invalid"]);
    expect(codes({ slices: { plan: "tenant.plan" } })).toEqual(["eval.slice-empty"]);
    expect(codes({ slices: { missing: "input.nothing" } })).toEqual(["eval.slice-empty"]);
  });

  it("a tolerance is a share from 0 to 1", () => {
    expect(codes({ sliceTolerance: 0.1 })).toEqual([]);
    for (const bad of [-0.1, 1.5, Number.NaN])
      expect(codes({ sliceTolerance: bad })).toEqual(["eval.tolerance-invalid"]);
  });

  it("driftMinSamples is a whole number from 5 (#866)", () => {
    expect(codes({ driftMinSamples: 5 })).toEqual([]);
    expect(codes({ driftMinSamples: 30 })).toEqual([]);
    for (const bad of [4, 0, -5, 5.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(codes({ driftMinSamples: bad })).toEqual(["eval.drift-min-samples-invalid"]);
  });

  it("a Pareto budget is a share from 0 (the retry rate to 1), and a cost budget has its twin in tokens", () => {
    expect(
      codes({
        pareto: { maxCostDelta: 0.2, maxTokenDelta: 0.2, maxLatencyDelta: 1, maxRetryRate: 0.1 },
      }),
    ).toEqual([]);
    expect(codes({ pareto: { maxTokenDelta: 0.2 } })).toEqual([]);
    expect(codes({ pareto: { maxCostDelta: 0.2 } })).toEqual(["eval.pareto-token-twin"]);
    expect(codes({ pareto: { maxCostDelta: -1, maxTokenDelta: 0.1 } })).toEqual([
      "eval.pareto-invalid",
    ]);
    expect(codes({ pareto: { maxRetryRate: 2 } })).toEqual(["eval.pareto-invalid"]);
  });

  it("a noise floor is a share from 0", () => {
    expect(codes({ ratchetNoiseFloor: { cost: 0, latency: 0.5 } })).toEqual([]);
    expect(codes({ ratchetNoiseFloor: { tokens: -0.01 } })).toEqual(["eval.ratchet-floor-invalid"]);
  });

  it("#1468: a holdout is a digest-pinned reference, a threshold from 0 to 1 and a budget of whole queries from 1", () => {
    const hex = "ab".repeat(32);
    expect(
      codes({ holdoutReference: `holdout:sha256:${hex}`, holdoutMaxGap: 0, holdoutBudget: 1 }),
    ).toEqual([]);
    expect(codes({ holdoutReference: `s3://bucket/desk@sha256:${hex}`, holdoutMaxGap: 1 })).toEqual(
      [],
    );
    expect(codes({ holdoutReference: "holdout:latest" })).toEqual(["eval.holdout-invalid"]);
    expect(codes({ holdoutReference: "s3://bucket/desk@v3" })).toEqual(["eval.holdout-invalid"]);
    expect(codes({ holdoutMaxGap: 1.1 })).toEqual(["eval.holdout-invalid"]);
    expect(codes({ holdoutMaxGap: -0.1 })).toEqual(["eval.holdout-invalid"]);
    expect(codes({ holdoutBudget: 0 })).toEqual(["eval.holdout-invalid"]);
    expect(codes({ holdoutBudget: 1.5 })).toEqual(["eval.holdout-invalid"]);
    expect(codes({ holdoutReference: "x", holdoutMaxGap: 2, holdoutBudget: 0 })).toEqual([
      "eval.holdout-invalid",
      "eval.holdout-invalid",
      "eval.holdout-invalid",
    ]);
    const [one] = policyViolations(meta({ holdoutBudget: 0 }));
    expect(one?.message).toBe("desk-eval-suite: holdoutBudget is a whole number from 1, got 0");
  });
});
