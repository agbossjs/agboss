/**
 * #1665 B1, B2: two weeks of hourly looks at variants that are control's equal roll back at most 5 % of the experiments, every
 * default guardrail on; a variant that is truly bad is stopped in hours. A small seeded run of what ADR-0048 reports from a large one.
 */
import { describe, expect, it } from "vitest";
import {
  rolledBackAt,
  simulated,
  simulatedExperiment,
  firstRollbackOf,
  type Traffic,
} from "./simulated-experiments.js";
import { seededRandom } from "./seeded-random.js";

const SPARSE: Traffic = { control: 95, variant: 5, variants: 1 };
const DENSE: Traffic = { control: 200, variant: 200, variants: 1 };
const FIVE: Traffic = { control: 120, variant: 40, variants: 5 };

describe("336 hourly looks at a variant identical to control (#1665 B1, B2)", () => {
  // split by rate and batch so each test finishes well under vitest's 20 s timeout under Stryker instrumentation
  it.each([
    ["sparse, 95/5 an hour, 2 % (batch 1)", SPARSE, 0.02, 1_665, 30],
    ["sparse, 95/5 an hour, 2 % (batch 2)", SPARSE, 0.02, 1_765, 30],
    ["sparse, 95/5 an hour, 5 % (batch 1)", SPARSE, 0.05, 1_666, 30],
    ["sparse, 95/5 an hour, 5 % (batch 2)", SPARSE, 0.05, 1_766, 30],
    ["sparse, 95/5 an hour, 10 % (batch 1)", SPARSE, 0.1, 1_667, 30],
    ["sparse, 95/5 an hour, 10 % (batch 2)", SPARSE, 0.1, 1_767, 30],
    ["dense, 200/200 an hour, 2 % (batch 1a)", DENSE, 0.02, 1_665, 20],
    ["dense, 200/200 an hour, 2 % (batch 1b)", DENSE, 0.02, 1_685, 20],
    ["dense, 200/200 an hour, 2 % (batch 2a)", DENSE, 0.02, 1_765, 20],
    ["dense, 200/200 an hour, 2 % (batch 2b)", DENSE, 0.02, 1_785, 20],
    ["dense, 200/200 an hour, 5 % (batch 1a)", DENSE, 0.05, 1_666, 20],
    ["dense, 200/200 an hour, 5 % (batch 1b)", DENSE, 0.05, 1_686, 20],
    ["dense, 200/200 an hour, 5 % (batch 2a)", DENSE, 0.05, 1_766, 20],
    ["dense, 200/200 an hour, 5 % (batch 2b)", DENSE, 0.05, 1_786, 20],
    ["dense, 200/200 an hour, 10 % (batch 1a)", DENSE, 0.1, 1_667, 20],
    ["dense, 200/200 an hour, 10 % (batch 1b)", DENSE, 0.1, 1_687, 20],
    ["dense, 200/200 an hour, 10 % (batch 2a)", DENSE, 0.1, 1_767, 20],
    ["dense, 200/200 an hour, 10 % (batch 2b)", DENSE, 0.1, 1_787, 20],
    ["five variants, 120/40 an hour, 2 % (batch 1a)", FIVE, 0.02, 1_665, 5],
    ["five variants, 120/40 an hour, 2 % (batch 1b)", FIVE, 0.02, 1_670, 5],
    ["five variants, 120/40 an hour, 2 % (batch 2a)", FIVE, 0.02, 1_675, 5],
    ["five variants, 120/40 an hour, 2 % (batch 2b)", FIVE, 0.02, 1_680, 5],
    ["five variants, 120/40 an hour, 5 % (batch 1a)", FIVE, 0.05, 1_666, 5],
    ["five variants, 120/40 an hour, 5 % (batch 1b)", FIVE, 0.05, 1_671, 5],
    ["five variants, 120/40 an hour, 5 % (batch 2a)", FIVE, 0.05, 1_676, 5],
    ["five variants, 120/40 an hour, 5 % (batch 2b)", FIVE, 0.05, 1_681, 5],
    ["five variants, 120/40 an hour, 10 % (batch 1a)", FIVE, 0.1, 1_667, 5],
    ["five variants, 120/40 an hour, 10 % (batch 1b)", FIVE, 0.1, 1_672, 5],
    ["five variants, 120/40 an hour, 10 % (batch 2a)", FIVE, 0.1, 1_677, 5],
    ["five variants, 120/40 an hour, 10 % (batch 2b)", FIVE, 0.1, 1_682, 5],
  ])(
    "%s: at most 5 %% of the experiments roll anything back",
    async (_name, traffic, rate, seed, count) => {
      const { rolledBack } = await simulated(seed, count, traffic, {
        control: rate,
        variant: rate,
      });

      expect(rolledBack).toBeLessThanOrEqual(0.05);
    },
  );

  it("the last look rolls back what any look did, and the first that did is found: every look made one by one", () => {
    const random = seededRandom(11);
    const experiment = simulatedExperiment(random, SPARSE, { control: 0.05, variant: 0.25 });

    // 24 hourly looks keep the linear scan well under vitest's 20 s timeout under Stryker coverage (first rollback is at hour 7)
    const looks = Array.from({ length: 24 }, (_, at) => rolledBackAt(experiment, at + 1));
    const first = looks.findIndex((ids) => ids.length > 0) + 1;

    expect(first).toBeGreaterThan(0);
    expect(looks.slice(first - 1).every((ids) => ids.length > 0)).toBe(true);
    expect(firstRollbackOf(experiment, "v0")).toBe(first);
  });
});

describe("a variant that is truly bad (#1665 B1, B2)", () => {
  it.each([
    ["sparse, 5 % → 30 %", SPARSE, { control: 0.05, variant: 0.3 }, 24],
    ["dense, 5 % → 10 %", DENSE, { control: 0.05, variant: 0.1 }, 12],
    [
      "dense, sound for ten days and then 5 % → 15 %",
      DENSE,
      { control: 0.05, variant: 0.15, breaksAt: 240 },
      252,
    ],
    ["one of five, 5 % → 15 %", FIVE, { control: 0.05, variant: 0.15 }, 24],
  ] as const)(
    "%s: is stopped in at least nine of ten experiments in time",
    async (_name, traffic, rates, by) => {
      const { hours } = await simulated(77, 10, traffic, rates, true);

      expect(hours.filter((hour) => hour <= by).length).toBeGreaterThanOrEqual(9);
    },
  );
});
