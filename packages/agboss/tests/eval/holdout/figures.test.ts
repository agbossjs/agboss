import { describe, expect, it } from "vitest";
import {
  budgetOf,
  DEFAULT_HOLDOUT_BUDGET,
  DEFAULT_HOLDOUT_MAX_GAP,
  gapOf,
  holdoutGapMessage,
  holdoutReportOf,
  isHoldoutBudget,
  isHoldoutMaxGap,
  isPassRate,
  maxGapOf,
  queriesLeftOf,
  utcMonthOf,
} from "../../../src/eval/holdout/index.js";

describe("#1468: the gap, the threshold and what is reported", () => {
  it("is the visible pass rate minus the hidden one, overall", () => {
    expect(gapOf({ passed: 9, total: 10 }, { passed: 6, total: 10 })).toBeCloseTo(0.3, 12);
    expect(gapOf({ passed: 1, total: 2 }, { passed: 3, total: 4 })).toBe(-0.25);
  });

  it("fails only a gap over the threshold, and is not moved by a rounding error at it", () => {
    const at = holdoutReportOf("s", { passed: 8, total: 10 }, { passed: 7, total: 10 }, 0.1);
    expect(at).toEqual({
      suite: "s",
      gap: expect.closeTo(0.1, 12) as number,
      holdoutMaxGap: 0.1,
      verdict: "pass",
    });
    expect(
      holdoutReportOf("s", { passed: 8, total: 10 }, { passed: 69, total: 100 }, 0.1).verdict,
    ).toBe("fail");
    expect(holdoutReportOf("s", { passed: 0, total: 1 }, { passed: 1, total: 1 }, 0).verdict).toBe(
      "pass",
    );
    expect(
      holdoutReportOf("s", { passed: 1, total: 100 }, { passed: 0, total: 100 }, 0).verdict,
    ).toBe("fail");
  });

  it("prints the gap and the threshold and nothing of the cases", () => {
    const report = holdoutReportOf(
      "desk-eval-suite",
      { passed: 9, total: 10 },
      { passed: 6, total: 10 },
      0.1,
    );
    expect(holdoutGapMessage(report)).toBe(
      "[eval.holdout-gap] desk-eval-suite: the visible set passes 0.300 more than the hidden one; holdoutMaxGap is 0.100",
    );
  });

  it.each([
    [{ passed: 0, total: 1 }, true],
    [{ passed: 3, total: 3 }, true],
    [{ passed: 0, total: 0 }, false],
    [{ passed: 4, total: 3 }, false],
    [{ passed: -1, total: 3 }, false],
    [{ passed: 1.5, total: 3 }, false],
    [{ passed: 1, total: 2.5 }, false],
    [{ passed: Number.POSITIVE_INFINITY, total: Number.POSITIVE_INFINITY }, false],
  ])("takes %j as a pass rate: %s", (rate, ok) => {
    expect(isPassRate(rate)).toBe(ok);
  });
});

describe("#1468: the monthly budget and its threshold", () => {
  it("defaults to ten queries a month and a gap of 0.10", () => {
    expect(DEFAULT_HOLDOUT_BUDGET).toBe(10);
    expect(DEFAULT_HOLDOUT_MAX_GAP).toBe(0.1);
    expect(budgetOf(undefined, undefined)).toBe(10);
    expect(maxGapOf(undefined, undefined)).toBe(0.1);
  });

  it("takes the suite's own, then the project's", () => {
    expect(budgetOf(3, 5)).toBe(3);
    expect(budgetOf(undefined, 5)).toBe(5);
    expect(maxGapOf(0.2, 0.3)).toBe(0.2);
    expect(maxGapOf(0, 0.3)).toBe(0);
    expect(maxGapOf(undefined, 0.3)).toBe(0.3);
  });

  it("counts the UTC calendar month", () => {
    expect(utcMonthOf(new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12");
    expect(utcMonthOf(new Date("2027-01-01T00:00:00.000Z"))).toBe("2027-01");
    // 00:30 on the 1st at +02:00 is still the month before in UTC
    expect(utcMonthOf(new Date("2027-01-01T00:30:00+02:00"))).toBe("2026-12");
  });

  it("leaves what is left, never below zero", () => {
    expect(queriesLeftOf(10, 3)).toBe(7);
    expect(queriesLeftOf(10, 10)).toBe(0);
    expect(queriesLeftOf(10, 12)).toBe(0);
  });

  it.each([
    [1, true],
    [10, true],
    [0, false],
    [-1, false],
    [1.5, false],
    ["10", false],
    [Number.NaN, false],
    [Number.POSITIVE_INFINITY, false],
    [undefined, false],
  ])("takes %j as a budget: %s", (value, ok) => {
    expect(isHoldoutBudget(value)).toBe(ok);
  });

  it.each([
    [0, true],
    [1, true],
    [0.1, true],
    [-0.01, false],
    [1.01, false],
    [Number.NaN, false],
    ["0.1", false],
    [undefined, false],
  ])("takes %j as a gap threshold: %s", (value, ok) => {
    expect(isHoldoutMaxGap(value)).toBe(ok);
  });
});
