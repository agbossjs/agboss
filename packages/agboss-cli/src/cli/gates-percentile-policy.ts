import { z } from "zod";
import { percentilesOf } from "@agboss/core/internal";
import { CliError } from "./errors.js";

/**
 * The opt-in percentile ratchets of an eval gate (#1550): `maxLatencyP95IncreasePct` and
 * `maxCostP95IncreasePct` in `gates.<trigger>.eval`. Only the deterministic eval suite is compared —
 * its cases' latency and spend, p95 of this run against p95 of the suite's baseline, once both have
 * 20 cases (below that a p95 is unknown, and an unknown figure never fails a gate). Production history
 * never gates a pull request: it moves with the traffic, not with the change.
 */

/** The lines `gates-policy.ts` spreads into its eval lines. */
export const percentileLines = {
  /** Fail while the suite's p95 latency is this many percent above its baseline's (`eval.percentile-regressed`, exit 5). */
  maxLatencyP95IncreasePct: z.number().positive().optional(),
  /** Fail while the suite's p95 spend per case is this many percent above its baseline's. */
  maxCostP95IncreasePct: z.number().positive().optional(),
};

/** What the ratchets are asked. */
export interface PercentileRatchets {
  readonly maxLatencyP95IncreasePct?: number | undefined;
  readonly maxCostP95IncreasePct?: number | undefined;
}

/** One figure that went past its ratchet. */
export interface PercentileBreach {
  readonly suite: string;
  readonly measure: "latency" | "cost";
  readonly baseline: number;
  readonly candidate: number;
  readonly increasePct: number;
  readonly limitPct: number;
}

/** What a suite's report says of one case's cost and time: the part of `EvalCaseMetrics` the ratchets read. */
interface CaseMetrics {
  readonly latencyMs?: number | undefined;
  readonly usd: number;
}

/** What a ratchet reads of a suite's run: its name and its cases' figures. */
export interface SuiteFigures {
  readonly suite: string;
  readonly cases: readonly {
    readonly executed: number;
    readonly metrics?: CaseMetrics | undefined;
  }[];
}

/** The p95 of one measure over the cases that ran; `null` below 20 cases. */
function p95Of(
  report: SuiteFigures,
  pick: (one: CaseMetrics) => number | undefined,
): number | null {
  const values = report.cases.flatMap((one) => {
    const value = one.metrics === undefined || one.executed === 0 ? undefined : pick(one.metrics);
    return value === undefined ? [] : [value];
  });
  return percentilesOf(values).p95;
}

/** The ratchets a run went past against its baseline: none when a side has fewer than 20 cases or a zero baseline. */
export function percentileBreachesOf(
  ratchets: PercentileRatchets,
  baseline: SuiteFigures,
  candidate: SuiteFigures,
): readonly PercentileBreach[] {
  const asked = [
    ["latency", ratchets.maxLatencyP95IncreasePct, (m: CaseMetrics) => m.latencyMs],
    ["cost", ratchets.maxCostP95IncreasePct, (m: CaseMetrics) => m.usd],
  ] as const;
  return asked.flatMap(([measure, limit, pick]) => {
    if (limit === undefined) return [];
    const before = p95Of(baseline, pick);
    const after = p95Of(candidate, pick);
    if (before === null || after === null || before <= 0) return [];
    const increasePct = ((after - before) / before) * 100;
    return increasePct > limit
      ? [
          {
            suite: candidate.suite,
            measure,
            baseline: before,
            candidate: after,
            increasePct,
            limitPct: limit,
          },
        ]
      : [];
  });
}

/** The quality failure (exit 5) of a run past its ratchets; none without a breach. */
export function percentileFailure(breaches: readonly PercentileBreach[]): CliError | undefined {
  if (breaches.length === 0) return undefined;
  const text = breaches
    .map(
      (one) =>
        `${one.suite}: p95 ${one.measure} ${one.baseline.toFixed(4)} → ${one.candidate.toFixed(4)} (+${one.increasePct.toFixed(1)}%, limit +${String(one.limitPct)}%)`,
    )
    .join("; ");
  return new CliError(
    "quality",
    "eval.percentile-regressed",
    `the eval's p95 went past its ratchet: ${text}`,
  );
}
