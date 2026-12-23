/** #1665 AC5: the normal distribution the verdicts are read from — against reference values to 12 digits. */
import { describe, expect, it } from "vitest";
import { normalCdf, normalQuantile } from "../../src/experiments/normal.js";

const REFERENCE: readonly (readonly [number, number])[] = [
  [0, 0.5],
  [0.5, 0.691462461274013],
  [1, 0.8413447460685429],
  [1.644853626951472, 0.95],
  [1.96, 0.9750021048517795],
  [2.5758293035489, 0.995],
  [3, 0.9986501019683699],
  [-3, 0.0013498980316300957],
  [5, 0.9999997133484281],
];

describe("normalCdf", () => {
  it.each(REFERENCE)("Φ(%s) is %s", (x, expected) => {
    expect(Math.abs(normalCdf(x) - expected)).toBeLessThan(1e-12);
  });

  it("is symmetric, and keeps the tail's relative accuracy far out", () => {
    expect(normalCdf(-1.3) + normalCdf(1.3)).toBeCloseTo(1, 14);
    expect(normalCdf(-6.5) / 4.016000583859125e-11).toBeCloseTo(1, 6);
    expect(normalCdf(40)).toBe(1);
    expect(normalCdf(-40)).toBe(0);
  });
});

describe("normalQuantile", () => {
  it.each(REFERENCE)("inverts Φ(%s)", (x, p) => {
    expect(Math.abs(normalQuantile(p) - x)).toBeLessThan(1e-9);
  });

  it("is 0 at one half and refuses a probability outside (0, 1)", () => {
    expect(normalQuantile(0.5)).toBe(0);
    for (const p of [0, 1, -0.1, 1.1, Number.NaN])
      expect(() => normalQuantile(p)).toThrow(RangeError);
  });
});
