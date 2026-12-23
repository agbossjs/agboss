/**
 * #1665 AC5: a canary compared hour against hour is not fooled by a change of weights mid-day, and `K` arms looked at
 * four times by Holm's step-down with O'Brien–Fleming spending keep the family-wise error under 5 %. Every run is seeded.
 */
import { describe, expect, it } from "vitest";
import { stepAlphas } from "../../src/experiments/alpha-spending.js";
import { holmRejections } from "../../src/experiments/holm.js";
import {
  pValueOf,
  pooledDifference,
  stratifiedDifference,
  type Stratum,
} from "../../src/experiments/statistics.js";
import { eventsOf, seededRandom } from "./seeded-random.js";

const ALPHA = 0.05;
const LOOKS = 4;
const HOURS_PER_LOOK = 6;

/** One hour's runs for `arms` against control: the traffic share of each arm `share`, the event rates given. */
function hourOf(
  random: () => number,
  rates: { readonly control: number; readonly arm: number },
  runs: { readonly control: number; readonly arm: number },
): Stratum {
  return {
    controlRuns: runs.control,
    controlEvents: eventsOf(random, runs.control, rates.control),
    variantRuns: runs.arm,
    variantEvents: eventsOf(random, runs.arm, rates.arm),
  };
}

/** Whether Holm over the arms, at the look's share of the error, rejects any arm: the p-values are two-sided. */
function rejectsAt(arms: readonly (readonly Stratum[])[], alphaStep: number): readonly string[] {
  const pValues = Object.fromEntries(
    arms.map((strata, arm) => [
      `v${String(arm)}`,
      pValueOf(stratifiedDifference(strata), "two-sided"),
    ]),
  );
  return holmRejections(pValues, alphaStep);
}

describe("five arms of one rate, four looks (#1665 AC5)", () => {
  it("Holm + O'Brien–Fleming spending: the family-wise false rejection stays under 5 % over 1 000 seeded experiments", () => {
    const random = seededRandom(20_261_223);
    const fractions = Array.from({ length: LOOKS }, (_, look) => (look + 1) / LOOKS);
    // the error each look may spend, added up as it goes: look k tests at the error spent so far
    const spent = stepAlphas("obrien-fleming", ALPHA, fractions).reduce<number[]>(
      (sums, step) => [...sums, (sums.at(-1) ?? 0) + step],
      [],
    );
    let falseRejections = 0;
    const experiments = 1_000;

    for (let experiment = 0; experiment < experiments; experiment += 1) {
      const arms: Stratum[][] = Array.from({ length: 5 }, () => []);
      let rejected = false;
      for (let look = 0; look < LOOKS && !rejected; look += 1) {
        for (let hour = 0; hour < HOURS_PER_LOOK; hour += 1)
          for (const arm of arms)
            arm.push(hourOf(random, { control: 0.08, arm: 0.08 }, { control: 120, arm: 40 }));
        rejected = rejectsAt(arms, spent[look] ?? 0).length > 0;
      }
      if (rejected) falseRejections += 1;
    }

    expect(falseRejections / experiments).toBeLessThan(ALPHA);
  });

  it("a variant that is really 6 points worse is rejected by the last look in nearly every experiment", () => {
    const random = seededRandom(7);
    let detected = 0;
    const experiments = 200;

    for (let experiment = 0; experiment < experiments; experiment += 1) {
      const arms: Stratum[][] = [[], [], [], [], []];
      for (let hour = 0; hour < LOOKS * HOURS_PER_LOOK; hour += 1)
        arms.forEach((arm, at) =>
          arm.push(
            hourOf(
              random,
              { control: 0.08, arm: at === 0 ? 0.14 : 0.08 },
              { control: 120, arm: 40 },
            ),
          ),
        );
      if (rejectsAt(arms, ALPHA).includes("v0")) detected += 1;
    }

    expect(detected / experiments).toBeGreaterThan(0.9);
  });
});

describe("a change of weights mid-day (#1665 AC5)", () => {
  it("a canary 2 points better in every hour is not rolled back when its share goes from 2 % to 30 % into the evening peak", () => {
    const random = seededRandom(99);
    const day: Stratum[] = [];
    for (let hour = 0; hour < 12; hour += 1)
      day.push(hourOf(random, { control: 0.01, arm: 0.0 }, { control: 980, arm: 20 }));
    for (let hour = 0; hour < 12; hour += 1)
      day.push(hourOf(random, { control: 0.15, arm: 0.13 }, { control: 700, arm: 300 }));

    const stratified = stratifiedDifference(day);

    expect(pooledDifference(day)).toBeGreaterThan(0.04);
    expect(stratified.difference).toBeLessThan(0);
    expect(pValueOf(stratified, "greater")).toBeGreaterThan(0.5);
  });
});
