/**
 * #1550 AC2: the opt-in p95 ratchets of an eval gate — `maxLatencyP95IncreasePct` and `maxCostP95IncreasePct`.
 * They compare the suite's cases' latency and spend (p95) with its baseline's, only once both have 20 cases; an
 * unknown p95 never fails; a breach is `eval.percentile-regressed`, exit 5 (quality). They are lines of an eval gate
 * only: production history never gates a pull request.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { percentileBreachesOf, percentileFailure } from "../../src/cli/gates-percentile-policy.js";
import { readGatesPolicy } from "../../src/cli/gates-policy.js";

const suiteOf = (count: number, latency: (n: number) => number, usd: (n: number) => number) => ({
  suite: "desk-eval-suite",
  cases: Array.from({ length: count }, (_, index) => ({
    executed: 1,
    metrics: { latencyMs: latency(index + 1), usd: usd(index + 1), tokens: 10, retryRate: 0 },
  })),
});

const policyOf = (line: string) => {
  const root = mkdtempSync(join(tmpdir(), "agboss-gate-percentiles-"));
  writeFileSync(join(root, "gates.yaml"), `gates:\n  pull-request:\n    eval: { ${line} }\n`);
  return readGatesPolicy(root);
};

describe("#1550: the lines of gates.yaml", () => {
  it("takes the two ratchets on an eval gate and refuses a non-positive or unknown one", () => {
    expect(policyOf("maxLatencyP95IncreasePct: 20, maxCostP95IncreasePct: 10.5")).toBeDefined();
    expect(() => policyOf("maxLatencyP95IncreasePct: 0")).toThrow(CliError);
    expect(() => policyOf("maxLatencyP95IncreasePct: -5")).toThrow(CliError);
    expect(() => policyOf("maxCostP95Increase: 5")).toThrow(CliError);
  });
});

describe("#1550: the ratchets", () => {
  const base = suiteOf(
    20,
    (n) => n * 100,
    (n) => n / 100,
  );

  it("fails the p95 latency past its limit and says by how much; within the limit it passes", () => {
    const slower = suiteOf(
      20,
      (n) => n * 130,
      (n) => n / 100,
    );

    const found = percentileBreachesOf({ maxLatencyP95IncreasePct: 20 }, base, slower);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      measure: "latency",
      baseline: 1900,
      candidate: 2470,
      limitPct: 20,
    });
    expect(found[0]?.increasePct).toBeCloseTo(30);
    expect(percentileBreachesOf({ maxLatencyP95IncreasePct: 30 }, base, slower)).toEqual([]);
  });

  it("the cost ratchet reads the spend; a ratchet not asked reads nothing", () => {
    const dearer = suiteOf(
      20,
      (n) => n * 100,
      (n) => (n / 100) * 2,
    );

    expect(percentileBreachesOf({ maxCostP95IncreasePct: 50 }, base, dearer)[0]).toMatchObject({
      measure: "cost",
      increasePct: 100,
    });
    expect(percentileBreachesOf({ maxLatencyP95IncreasePct: 50 }, base, dearer)).toEqual([]);
    expect(percentileBreachesOf({}, base, dearer)).toEqual([]);
  });

  it("fewer than 20 cases on either side is an unknown p95: never a failure", () => {
    const small = suiteOf(
      19,
      (n) => n * 1000,
      (n) => n,
    );

    expect(percentileBreachesOf({ maxLatencyP95IncreasePct: 1 }, base, small)).toEqual([]);
    expect(percentileBreachesOf({ maxLatencyP95IncreasePct: 1 }, small, base)).toEqual([]);
  });

  it("a baseline of zero cannot be compared, and a faster run passes", () => {
    const free = suiteOf(
      20,
      (n) => n * 100,
      () => 0,
    );

    expect(percentileBreachesOf({ maxCostP95IncreasePct: 1 }, free, base)).toEqual([]);
    expect(
      percentileBreachesOf(
        { maxLatencyP95IncreasePct: 1 },
        base,
        suiteOf(
          20,
          (n) => n * 10,
          () => 0,
        ),
      ),
    ).toEqual([]);
  });

  it("a breach is the quality failure eval.percentile-regressed (exit 5); none is no failure", () => {
    const slower = suiteOf(
      20,
      (n) => n * 200,
      (n) => n / 100,
    );
    const failure = percentileFailure(
      percentileBreachesOf({ maxLatencyP95IncreasePct: 20 }, base, slower),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect(failure).toMatchObject({ kind: "quality", code: "eval.percentile-regressed" });
    expect(failure?.message).toContain(
      "desk-eval-suite: p95 latency 1900.0000 → 3800.0000 (+100.0%, limit +20%)",
    );
    expect(percentileFailure([])).toBeUndefined();
  });
});
