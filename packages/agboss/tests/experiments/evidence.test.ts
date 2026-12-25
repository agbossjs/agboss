/** #1665 B1, B2: the always-valid evidence — its expectation under the null counted exactly, its limits, and the bound read from it. */
import { describe, expect, it } from "vitest";
import { evidenceOfRate, evidenceOver, lowerBoundOf } from "../../src/experiments/evidence.js";
import {
  isP95Known,
  KNOWN_TO_MS,
  p95DurationMs,
  runsOver,
} from "../../src/experiments/histogram.js";
import { LAST, latencyOf } from "../../src/testing/contracts/reflection-rollup-data.js";
import { stratifiedDifference, type Stratum } from "../../src/experiments/statistics.js";

const hour = (
  [controlRuns, controlEvents]: readonly [number, number],
  [variantRuns, variantEvents]: readonly [number, number],
): Stratum => ({ controlRuns, controlEvents, variantRuns, variantEvents });

const choose = (n: number, k: number): number =>
  Array.from({ length: k }, (_, at) => (n - at) / (at + 1)).reduce((all, one) => all * one, 1);
const binomial = (n: number, k: number, p: number): number =>
  choose(n, k) * p ** k * (1 - p) ** (n - k);

/** The chance, over every outcome of three hours, that the evidence ever reaches `threshold` with these true rates of each hour. */
function chanceToReach(
  threshold: number,
  limit: number,
  rates: readonly (readonly [control: number, variant: number])[],
): number {
  const [C, V] = [4, 3];
  const walk = (seen: readonly Stratum[], chance: number): number => {
    if (seen.length > 0 && evidenceOver(seen, limit) >= threshold) return chance;
    const now = rates[seen.length];
    if (now === undefined) return 0;
    let sum = 0;
    for (let c = 0; c <= C; c += 1)
      for (let v = 0; v <= V; v += 1)
        sum += walk(
          [...seen, hour([C, c], [V, v])],
          chance * binomial(C, c, now[0]) * binomial(V, v, now[1]),
        );
    return sum;
  };
  return walk([], 1);
}

describe("evidenceOver: a look after every hour (#1665 B2)", () => {
  it("reaches 1/alpha with a chance of at most alpha under the null — counted over every outcome, the rates changing by the hour", () => {
    const nulls: readonly (readonly [number, (readonly [number, number])[]])[] = [
      [
        0,
        [
          [0.02, 0.02],
          [0.02, 0.02],
          [0.02, 0.02],
        ],
      ],
      [
        0,
        [
          [0.5, 0.5],
          [0.1, 0.1],
          [0.9, 0.9],
        ],
      ],
      [
        0,
        [
          [0.4, 0.1],
          [0.3, 0.3],
          [0.2, 0.2],
        ],
      ],
      [
        0.05,
        [
          [0.05, 0.1],
          [0.4, 0.45],
          [0.01, 0.06],
        ],
      ],
      [
        0.25,
        [
          [0.1, 0.35],
          [0.5, 0.75],
          [0.1, 0.35],
        ],
      ],
      [
        -0.1,
        [
          [0.3, 0.2],
          [0.6, 0.5],
          [0.15, 0.05],
        ],
      ],
    ];
    for (const [limit, rates] of nulls)
      for (const alpha of [0.5, 0.2, 0.05, 0.01])
        expect(
          chanceToReach(1 / alpha, limit, rates),
          `limit ${String(limit)} at ${String(alpha)}`,
        ).toBeLessThanOrEqual(alpha);
  });

  it("is no idle bound: rates that are far apart reach it in most outcomes of the same three hours", () => {
    expect(
      chanceToReach(20, 0, [
        [0.05, 0.95],
        [0.05, 0.95],
        [0.05, 0.95],
      ]),
    ).toBeGreaterThan(0.9);
  });

  it("is 1 with nothing seen, and an hour with one side only says nothing", () => {
    expect(evidenceOver([], 0)).toBe(1);
    expect(evidenceOver([hour([100, 0], [0, 0]), hour([0, 0], [100, 100])], 0)).toBe(1);
  });

  it("never falls as hours are added: a look later never takes back what an earlier one found", () => {
    const hours = [
      hour([50, 2], [50, 20]),
      ...Array.from({ length: 6 }, () => hour([50, 20], [50, 2])),
    ];
    const looks = hours.map((_, at) => evidenceOver(hours.slice(0, at + 1), 0));

    expect(looks[0]).toBeGreaterThan(1_000);
    expect(new Set(looks).size).toBe(1);
  });

  it("a variant that breaks late is found as soon as one that is broken from the start, but for the price of the wait", () => {
    const sound = Array.from({ length: 240 }, () => hour([200, 10], [200, 10]));
    const broken = Array.from({ length: 6 }, () => hour([200, 10], [200, 30]));

    expect(evidenceOver([...sound, ...broken], 0)).toBeGreaterThan(1_000);
  });

  it("stands on a limit no difference can pass, and at rates near 0 and 1", () => {
    expect(evidenceOver([hour([50, 0], [50, 50])], 1)).toBe(1);
    expect(evidenceOver([hour([5_000, 0], [5_000, 0])], -0.01)).toBeGreaterThan(1_000);
    // the first hour's guess of a 5 % rate is far off at 100 %: the stake put in later finds it
    const always = hour([5_000, 5_000], [5_000, 5_000]);
    expect(evidenceOver([always, always, always], -0.01)).toBeGreaterThan(100);
  });

  it("a change of weights into the evening peak does not make a better variant look worse (Simpson)", () => {
    const day = [
      ...Array.from({ length: 12 }, () => hour([980, 10], [20, 0])),
      ...Array.from({ length: 12 }, () => hour([700, 105], [300, 39])),
    ];

    expect(stratifiedDifference(day)).toBeLessThan(0);
    expect(evidenceOver(day, 0)).toBeLessThan(5);
  });
});

describe("lowerBoundOf: the confidence sequence the verdicts quote (#1665 B1)", () => {
  it("is the greatest limit the hours reject", () => {
    const hours = Array.from({ length: 10 }, () => hour([200, 10], [200, 60]));

    const low = lowerBoundOf(hours, 0.01);

    expect(low).toBeGreaterThan(0.15);
    expect(low).toBeLessThan(0.25);
    const [below, above] = [low - 0.001, low + 0.001];
    expect(evidenceOver(hours, below)).toBeGreaterThanOrEqual(100);
    expect(evidenceOver(hours, above)).toBeLessThan(100);
  });

  it("says nothing is certain with nothing seen", () => {
    expect(lowerBoundOf([], 0.05)).toBeCloseTo(-1, 5);
  });
});

describe("evidenceOfRate: with no control (#1665 M4)", () => {
  it("has an expectation of at most 1 at the limit and below it", () => {
    for (const rate of [0.5, 0.4, 0.1]) {
      const mean = Array.from({ length: 21 }, (_, failed) => failed).reduce(
        (sum, failed) => sum + binomial(20, failed, rate) * evidenceOfRate(failed, 20, 0.5),
        0,
      );
      expect(mean).toBeLessThanOrEqual(1 + 1e-9);
    }
  });

  it("grows with the failures, and a limit of 1 is off", () => {
    expect(evidenceOfRate(20, 20, 0.5)).toBeGreaterThan(10_000);
    expect(evidenceOfRate(10, 20, 0.5)).toBeLessThan(1);
    expect(evidenceOfRate(20, 20, 1)).toBe(1);
  });
});

describe("the execution p95 (#1665, the rule of #1664)", () => {
  it("is interpolated inside its bin, 24 hours in the open one, 0 with no runs", () => {
    expect(p95DurationMs([0, 0, 100, 0, 0, 0, 0, 0, 0])).toBeCloseTo(485, 9);
    expect(p95DurationMs([90, 0, 0, 10, 0, 0, 0, 0, 0])).toBeCloseTo(750, 9);
    expect(p95DurationMs([95, 5, 0, 0, 0, 0, 0, 0, 0])).toBeCloseTo(50, 9);
    expect(p95DurationMs(latencyOf({ [LAST]: 3 }))).toBe(KNOWN_TO_MS);
    expect(KNOWN_TO_MS).toBe(24 * 3_600_000);
    expect(p95DurationMs([])).toBe(0);
  });

  it("runsOver counts only the bins that begin at the limit or later", () => {
    const bins = [1, 2, 4, 8, 16, 32, 64, 128, 256];
    expect(runsOver(bins, 0)).toBe(511);
    expect(runsOver(bins, 200)).toBe(508);
    expect(runsOver(bins, 201)).toBe(504);
    expect(runsOver(bins, 60_001)).toBe(0);
    expect(runsOver(latencyOf({ 10: 1, 11: 2, [LAST]: 4 }), 600_000)).toBe(6);
  });

  it("is known below the last edge only, a run with no time taken for one above it", () => {
    expect(isP95Known([0, 0, 100], 100)).toBe(true);
    expect(isP95Known([0, 0, 100], 105)).toBe(true);
    expect(isP95Known([0, 0, 100], 106)).toBe(false);
    expect(isP95Known(latencyOf({ 2: 90, [LAST]: 10 }), 100)).toBe(false);
    expect(isP95Known([], 0)).toBe(false);
  });
});
