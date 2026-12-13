/**
 * #1550 AC3: the thresholds of soft limits (`[soft-limits.invalid-threshold]`), what a finished run is held to —
 * fixed ceilings, and `p99 × factor` only once the window has 100 samples — and how a workflow's own limits sit over
 * the application's. The shard `soft-limits` mutates `application/soft-limits.ts` and the rule in `limit-rules.ts`.
 */
import { describe, expect, it } from "vitest";
import { softLimitProblemsOf, softLimitViolations } from "../../src/application/limit-rules.js";
import {
  SoftLimitBasis,
  SoftLimitDimension,
  softLimitBreachesOf,
  softLimitsOver,
} from "../../src/application/soft-limits.js";
import { usd } from "../../src/units/index.js";
import { seconds } from "../../src/units/index.js";

const summary = {
  totalUsd: 1,
  outputTokens: 1000,
  totalTokens: 2000,
  activeDurationMs: 10_000,
  wallDurationMs: 10_000,
  pauseWaitMs: 0,
};
const window = (n: number, p99 = { active: 5000, tokens: 500, spend: 0.5 }) => ({
  sampleCount: n,
  activeDurationMs: { p50: 1, p95: 1, p99: p99.active },
  outputTokens: { p50: 1, p95: 1, p99: p99.tokens },
  spendUsd: { p50: 1, p95: 1, p99: p99.spend },
});

describe("#1550: the thresholds", () => {
  it("a factor above 1 and ceilings above 0 are fine, together or alone", () => {
    expect(softLimitProblemsOf({ exceedP99Factor: 1.5 })).toEqual([]);
    expect(
      softLimitProblemsOf({ maxExpectedUsd: usd(1), maxExpectedDuration: seconds(1) }),
    ).toEqual([]);
    expect(softLimitProblemsOf({ maxExpectedOutputTokens: 1, markAnomaly: false })).toEqual([]);
  });

  it.each([
    [{ exceedP99Factor: 1 }, "exceedP99Factor must be a number above 1, got 1"],
    [{ exceedP99Factor: 0.5 }, "exceedP99Factor must be a number above 1, got 0.5"],
    [{ exceedP99Factor: Number.NaN }, "exceedP99Factor must be a number above 1, got NaN"],
    [{ maxExpectedUsd: usd(0) }, "maxExpectedUsd must be a number above 0, got 0"],
    [{ maxExpectedOutputTokens: -1 }, "maxExpectedOutputTokens must be a number above 0, got -1"],
    [
      { maxExpectedDuration: Number.POSITIVE_INFINITY as never },
      "maxExpectedDuration must be a number above 0, got Infinity",
    ],
    [
      { exceedP99Factor: 2, markAnomaly: "yes" as never },
      "markAnomaly must be true or false, got yes",
    ],
  ])("%j is refused: %s", (limits, problem) => {
    expect(softLimitProblemsOf(limits)).toEqual([problem]);
  });

  it("limits that set nothing are refused, and each refusal is a rule violation naming its owner", () => {
    expect(softLimitProblemsOf({})).toEqual([
      "it sets no threshold: give exceedP99Factor, maxExpectedDuration, maxExpectedOutputTokens or maxExpectedUsd",
    ]);
    expect(softLimitProblemsOf({ markAnomaly: true })).toHaveLength(1);
    expect(softLimitViolations(undefined, "w")).toEqual([]);
    const [violation] = softLimitViolations({ exceedP99Factor: 1 }, "desk-workflow");
    expect(violation?.code).toBe("soft-limits.invalid-threshold");
    expect(violation?.message).toContain("its softLimits: exceedP99Factor must be");
  });

  it("a workflow's own fields sit over the application's, field by field", () => {
    expect(softLimitsOver(undefined, undefined)).toBeUndefined();
    expect(softLimitsOver({ exceedP99Factor: 2 }, undefined)).toEqual({ exceedP99Factor: 2 });
    expect(softLimitsOver(undefined, { exceedP99Factor: 3 })).toEqual({ exceedP99Factor: 3 });
    expect(
      softLimitsOver({ exceedP99Factor: 2, markAnomaly: false }, { exceedP99Factor: 3 }),
    ).toEqual({ exceedP99Factor: 3, markAnomaly: false });
  });
});

describe("#1550: what a finished run is held to", () => {
  it("a ceiling is held to at once, a run at it passes, one past it breaches in each dimension", () => {
    const breaches = softLimitBreachesOf(
      summary,
      { maxExpectedDuration: seconds(5), maxExpectedOutputTokens: 500, maxExpectedUsd: usd(0.5) },
      undefined,
    );

    expect(breaches.map((one) => [one.dimension, one.basis, one.observed, one.threshold])).toEqual([
      [SoftLimitDimension.Duration, SoftLimitBasis.Static, 10_000, 5_000],
      [SoftLimitDimension.OutputTokens, SoftLimitBasis.Static, 1000, 500],
      [SoftLimitDimension.Usd, SoftLimitBasis.Static, 1, 0.5],
    ]);
    expect(
      softLimitBreachesOf(
        summary,
        { maxExpectedDuration: seconds(10), maxExpectedUsd: usd(1) },
        undefined,
      ),
    ).toEqual([]);
  });

  it("the factor needs 100 samples: 99 never fire, 100 hold the run to p99 × factor", () => {
    expect(softLimitBreachesOf(summary, { exceedP99Factor: 1.5 }, window(99))).toEqual([]);
    expect(softLimitBreachesOf(summary, { exceedP99Factor: 1.5 }, undefined)).toEqual([]);

    const breaches = softLimitBreachesOf(summary, { exceedP99Factor: 1.5 }, window(100));
    expect(breaches.map((one) => [one.dimension, one.basis, one.threshold])).toEqual([
      [SoftLimitDimension.Duration, SoftLimitBasis.P99, 7500],
      [SoftLimitDimension.OutputTokens, SoftLimitBasis.P99, 750],
      [SoftLimitDimension.Usd, SoftLimitBasis.P99, 0.75],
    ]);
  });

  it("at exactly p99 × factor it passes; a zero p99 holds no one (no alarm from a free start)", () => {
    expect(
      softLimitBreachesOf(
        summary,
        { exceedP99Factor: 2 },
        window(100, { active: 5000, tokens: 500, spend: 0.5 }),
      ),
    ).toEqual([]);
    expect(
      softLimitBreachesOf(
        summary,
        { exceedP99Factor: 2 },
        window(100, { active: 0, tokens: 0, spend: 0 }),
      ),
    ).toEqual([]);
  });

  it("an unknown p99 (null) holds no one, and a ceiling and the factor can both breach", () => {
    const unknown = { ...window(100), activeDurationMs: { p50: 1, p95: 1, p99: null } };

    expect(
      softLimitBreachesOf(summary, { exceedP99Factor: 1.5 }, unknown).map((one) => one.dimension),
    ).toEqual([SoftLimitDimension.OutputTokens, SoftLimitDimension.Usd]);
    expect(
      softLimitBreachesOf(
        summary,
        { exceedP99Factor: 1.5, maxExpectedUsd: usd(0.1) },
        window(100),
      ).filter((one) => one.dimension === SoftLimitDimension.Usd),
    ).toHaveLength(2);
  });

  it("a ceiling alone is held to even with a window, and never to a p99 it did not ask for", () => {
    const breaches = softLimitBreachesOf(summary, { maxExpectedUsd: usd(0.5) }, window(100));

    expect(breaches.map((one) => [one.dimension, one.basis])).toEqual([
      [SoftLimitDimension.Usd, SoftLimitBasis.Static],
    ]);
  });

  it("a value that is no number, or no finite one, is no threshold, though it compares as one", () => {
    expect(softLimitProblemsOf({ exceedP99Factor: "2" as never })).toEqual([
      "exceedP99Factor must be a number above 1, got 2",
    ]);
    expect(softLimitProblemsOf({ exceedP99Factor: Number.POSITIVE_INFINITY })).toEqual([
      "exceedP99Factor must be a number above 1, got Infinity",
    ]);
    expect(softLimitProblemsOf({ maxExpectedUsd: "5" as never })).toEqual([
      "maxExpectedUsd must be a number above 0, got 5",
    ]);
    expect(softLimitProblemsOf({ maxExpectedDuration: Number.NaN as never })).toEqual([
      "maxExpectedDuration must be a number above 0, got NaN",
    ]);
  });

  it("a bad mark alone is that problem only, not also that nothing is set", () => {
    expect(softLimitProblemsOf({ markAnomaly: "yes" as never })).toEqual([
      "markAnomaly must be true or false, got yes",
    ]);
  });

  it("a violation names its owner as its node and its code", () => {
    const [violation] = softLimitViolations({ exceedP99Factor: 1 }, "desk-workflow");

    expect(violation).toMatchObject({
      code: "soft-limits.invalid-threshold",
      nodes: ["desk-workflow"],
    });
  });
});
