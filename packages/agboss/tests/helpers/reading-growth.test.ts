/** The measure of the linearity tests tells a reading in one pass from one that begins again at every character. */
import { expect, it } from "vitest";
import { NEAR_LINEAR, readingGrowth } from "./reading-growth.js";

const growthOf = (pattern: RegExp, length: number): number =>
  readingGrowth(
    (text) => pattern.test(text),
    { short: "a".repeat(length), long: "a".repeat(length * 4) },
    { rounds: 5, measurable: 0.05 },
  );

it("a pattern that begins again at every character is over the bound", () => {
  expect(growthOf(/a+@/, 5_000)).toBeGreaterThan(NEAR_LINEAR);
});

it("a pattern that reads the text once is under it", () => {
  expect(growthOf(/^a+@/, 400_000)).toBeLessThan(NEAR_LINEAR);
});
