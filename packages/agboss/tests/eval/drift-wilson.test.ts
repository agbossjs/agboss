/** #866 — the 95 % Wilson interval of a pass rate: the arithmetic every verdict of drift stands on. */
import { describe, expect, it } from "vitest";
import { wilsonInterval } from "../../src/eval/drift/index.js";
import { isIntervalBelow } from "../../src/eval/drift/wilson.js";

const Z2 = 1.96 * 1.96;

describe("the Wilson score interval", () => {
  it("all of n runs passed: the lower bound is n / (n + z²) and the upper is 1", () => {
    for (const n of [1, 5, 20]) {
      const found = wilsonInterval({ passed: n, executed: n });
      expect(found.lower).toBeCloseTo(n / (n + Z2), 12);
      expect(found.upper).toBe(1);
    }
  });

  it("none of n runs passed: the upper bound is z² / (n + z²) and the lower is 0", () => {
    for (const n of [1, 5, 20]) {
      const found = wilsonInterval({ passed: 0, executed: n });
      expect(found.upper).toBeCloseTo(Z2 / (n + Z2), 12);
      expect(found.lower).toBe(0);
    }
  });

  it("a middle rate is centred on the adjusted rate with the textbook half-width", () => {
    // 50 of 100: 0.5 ± 1.96 · sqrt(0.25 / 100 + z² / 40000) / (1 + z² / 100)
    const found = wilsonInterval({ passed: 50, executed: 100 });
    expect(found.lower).toBeCloseTo(0.4038, 4);
    expect(found.upper).toBeCloseTo(0.5962, 4);
    const skewed = wilsonInterval({ passed: 8, executed: 10 });
    expect(skewed.lower).toBeCloseTo(0.4902, 3);
    expect(skewed.upper).toBeCloseTo(0.9433, 3);
  });

  it("no run executed says nothing: the whole range", () => {
    expect(wilsonInterval({ passed: 0, executed: 0 })).toEqual({ lower: 0, upper: 1 });
  });

  it("more runs narrow the interval around the same rate", () => {
    const few = wilsonInterval({ passed: 4, executed: 5 });
    const many = wilsonInterval({ passed: 80, executed: 100 });
    expect(many.upper - many.lower).toBeLessThan(few.upper - few.lower);
  });

  it("the bounds stay in 0..1 and are ordered", () => {
    for (let executed = 0; executed <= 12; executed += 1)
      for (let passed = 0; passed <= executed; passed += 1) {
        const { lower, upper } = wilsonInterval({ passed, executed });
        expect(lower).toBeGreaterThanOrEqual(0);
        expect(upper).toBeLessThanOrEqual(1);
        expect(lower).toBeLessThanOrEqual(upper);
      }
  });

  it("counts that are no counts are refused, never rounded", () => {
    const refused = [
      { passed: 1.5, executed: 3 },
      { passed: -1, executed: 3 },
      { passed: 4, executed: 3 },
      { passed: 1, executed: -3 },
      { passed: 1, executed: 3.5 },
      { passed: Number.NaN, executed: 3 },
      { passed: 1, executed: Number.POSITIVE_INFINITY },
    ];
    for (const counts of refused) expect(() => wilsonInterval(counts)).toThrow(RangeError);
    expect(() => wilsonInterval({ passed: 4, executed: 3 })).toThrow(
      /passed is a whole number from 0 to executed \(3\), got 4/,
    );
    expect(() => wilsonInterval({ passed: 1, executed: -3 })).toThrow(
      /executed is a whole number from 0, got -3/,
    );
  });
});

describe("isIntervalBelow", () => {
  it("is true only when the upper bound is strictly under the other's lower bound", () => {
    expect(isIntervalBelow({ lower: 0, upper: 0.4 }, { lower: 0.5, upper: 1 })).toBe(true);
    expect(isIntervalBelow({ lower: 0, upper: 0.5 }, { lower: 0.5, upper: 1 })).toBe(false);
    expect(isIntervalBelow({ lower: 0, upper: 0.6 }, { lower: 0.5, upper: 1 })).toBe(false);
    expect(isIntervalBelow({ lower: 0.6, upper: 1 }, { lower: 0, upper: 0.5 })).toBe(false);
  });
});
