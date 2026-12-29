/**
 * #1665 B2: the chance of the always-valid evidence ever reaching its threshold, counted over every outcome. Apart from
 * the other evidence tests: thousands of looks outlast testTimeout under mutation instrumentation, so the `experiments`
 * shard leaves this file out.
 */
import { describe, expect, it } from "vitest";
import { evidenceOver } from "../../src/experiments/evidence.js";
import type { Stratum } from "../../src/experiments/statistics.js";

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
});
