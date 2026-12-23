/** #1665 AC5: the time-stratified difference (Cochran–Mantel–Haenszel weights), its interval, Holm's step-down and the alpha-spending steps. */
import { describe, expect, it } from "vitest";
import { stepAlphas, spentAlpha } from "../../src/experiments/alpha-spending.js";
import { adjustedByHolm, holmRejections } from "../../src/experiments/holm.js";
import {
  intervalOf,
  pooledDifference,
  pValueOf,
  stratifiedDifference,
  type Stratum,
} from "../../src/experiments/statistics.js";

const stratum = (
  control: readonly [number, number],
  variant: readonly [number, number],
): Stratum => ({
  controlRuns: control[0],
  controlEvents: control[1],
  variantRuns: variant[0],
  variantEvents: variant[1],
});

describe("stratifiedDifference (#1665 AC5)", () => {
  it("one stratum is the plain difference of the two rates, weighted n_c n_v / (n_c + n_v)", () => {
    const result = stratifiedDifference([stratum([100, 10], [100, 20])]);

    expect(result.difference).toBeCloseTo(0.1, 12);
    expect(result.weight).toBe(50);
    expect(result.strata).toBe(1);
    expect(result.runs).toEqual({ control: 100, variant: 100 });
  });

  it("weighs each hour by its own runs: Δ = Σ w (p_v − p_c) / Σ w", () => {
    const hours = [stratum([100, 10], [100, 20]), stratum([300, 3], [100, 2])];

    const result = stratifiedDifference(hours);

    const first = { weight: 50, difference: 0.1 };
    const second = { weight: 75, difference: 2 / 100 - 3 / 300 };
    expect(result.difference).toBeCloseTo(
      (first.weight * first.difference + second.weight * second.difference) /
        (first.weight + second.weight),
      12,
    );
  });

  it("leaves out an hour that has runs on one side only, and says how many it used", () => {
    const result = stratifiedDifference([
      stratum([100, 10], [100, 20]),
      stratum([50, 5], [0, 0]),
      stratum([0, 0], [40, 4]),
    ]);

    expect(result.strata).toBe(1);
    expect(result.difference).toBeCloseTo(0.1, 12);
  });

  it("has no difference and no variance when no hour has both sides", () => {
    expect(stratifiedDifference([])).toEqual({
      difference: 0,
      variance: Number.POSITIVE_INFINITY,
      weight: 0,
      strata: 0,
      runs: { control: 0, variant: 0 },
    });
    expect(stratifiedDifference([stratum([10, 1], [0, 0])]).strata).toBe(0);
  });

  it("the variance shrinks as runs grow and is positive when no event happened (adjusted rates)", () => {
    const small = stratifiedDifference([stratum([100, 0], [100, 0])]);
    const large = stratifiedDifference([stratum([10_000, 0], [10_000, 0])]);

    expect(small.variance).toBeGreaterThan(0);
    expect(large.variance).toBeLessThan(small.variance / 50);
  });

  it("Simpson's paradox: a canary better in every hour looks worse pooled, and is better stratified", () => {
    // morning 1% base error, the canary at 2% of the traffic; evening 15% base, the canary at 30%: better by 2 points in each
    const morning = stratum([980, 10], [20, 0]);
    const evening = stratum([700, 105], [300, 39]);

    const pooled = pooledDifference([morning, evening]);
    const stratified = stratifiedDifference([morning, evening]);

    expect(pooled).toBeGreaterThan(0.05);
    expect(stratified.difference).toBeLessThan(0);
  });
});

describe("intervalOf and pValueOf (#1665 AC5)", () => {
  const result = {
    difference: 0.04,
    variance: 0.0004,
    weight: 1,
    strata: 1,
    runs: { control: 1, variant: 1 },
  };

  it("a two-sided interval at the level: Δ ± z · sd", () => {
    const [low, high] = intervalOf(result, 0.95);

    expect(low).toBeCloseTo(0.04 - 1.959963984540054 * 0.02, 9);
    expect(high).toBeCloseTo(0.04 + 1.959963984540054 * 0.02, 9);
  });

  it("the p-value of Δ = 0: two-sided from z = Δ / sd, one-sided on the side asked", () => {
    expect(pValueOf(result, "two-sided")).toBeCloseTo(2 * (1 - 0.9772498680518208), 9);
    expect(pValueOf(result, "greater")).toBeCloseTo(1 - 0.9772498680518208, 9);
    expect(pValueOf(result, "less")).toBeCloseTo(0.9772498680518208, 9);
  });

  it("with no variance there is nothing to say: p is 1 and the interval is everything", () => {
    const empty = stratifiedDifference([]);

    expect(pValueOf(empty, "two-sided")).toBe(1);
    expect(intervalOf(empty, 0.95)).toEqual([Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]);
  });
});

describe("adjustedByHolm and holmRejections (#1665 AC5)", () => {
  it("the step-down adjustment: sorted p × (m − rank), never below an earlier one, at most 1", () => {
    expect(adjustedByHolm({ a: 0.01, b: 0.04, c: 0.03 })).toEqual({ a: 0.03, b: 0.06, c: 0.06 });
    expect(adjustedByHolm({ a: 0.6, b: 0.9 })).toEqual({ a: 1, b: 1 });
    expect(adjustedByHolm({})).toEqual({});
  });

  it("rejects the hypotheses whose adjusted p is at most alpha", () => {
    expect(holmRejections({ a: 0.01, b: 0.04, c: 0.03 }, 0.05)).toEqual(["a"]);
    expect(holmRejections({ a: 0.01, b: 0.04, c: 0.03 }, 0.06)).toEqual(["a", "b", "c"]);
    expect(holmRejections({ a: 0.5 }, 0.05)).toEqual([]);
  });
});

describe("spentAlpha and stepAlphas (#1665 AC5)", () => {
  it.each(["obrien-fleming", "pocock"] as const)(
    "%s spends all of alpha by the last look and none before the first",
    (kind) => {
      expect(spentAlpha(kind, 0.05, 1)).toBeCloseTo(0.05, 12);
      expect(spentAlpha(kind, 0.05, 0)).toBe(0);
      const steps = stepAlphas(kind, 0.05, [0.25, 0.5, 0.75, 1]);
      expect(steps.reduce((sum, step) => sum + step, 0)).toBeCloseTo(0.05, 12);
      for (const step of steps) expect(step).toBeGreaterThan(0);
    },
  );

  it("O'Brien–Fleming spends little early, Pocock evenly", () => {
    const fleming = stepAlphas("obrien-fleming", 0.05, [0.25, 0.5, 0.75, 1]);
    const pocock = stepAlphas("pocock", 0.05, [0.25, 0.5, 0.75, 1]);

    expect(fleming[0]).toBeLessThan(0.001);
    expect(pocock[0]).toBeGreaterThan(0.01);
    expect(fleming[3]).toBeGreaterThan(fleming[0] ?? 1);
  });

  it("matches the published O'Brien–Fleming spend at t = 0.5 for alpha 0.05 (0.0055745...)", () => {
    expect(spentAlpha("obrien-fleming", 0.05, 0.5)).toBeCloseTo(0.005574, 5);
  });

  it("refuses an information fraction outside [0, 1] or looks that go backwards", () => {
    expect(() => spentAlpha("pocock", 0.05, 1.1)).toThrow(RangeError);
    expect(() => stepAlphas("pocock", 0.05, [0.5, 0.4])).toThrow(RangeError);
  });
});
