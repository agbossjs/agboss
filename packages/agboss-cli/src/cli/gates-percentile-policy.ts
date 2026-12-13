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

/** One measure asked for: compared (the p95 of each side), or not, and why. */
type Compared =
  | {
      readonly measure: "latency" | "cost";
      readonly limit: number;
      readonly before: number;
      readonly after: number;
    }
  | { readonly measure: "latency" | "cost"; readonly skipped: string };

/** The measures the ratchets ask for, compared where both p95 are known and the baseline's is above 0. */
function comparedOf(
  ratchets: PercentileRatchets,
  baseline: SuiteFigures,
  candidate: SuiteFigures,
): readonly Compared[] {
  const asked = [
    ["latency", ratchets.maxLatencyP95IncreasePct, (m: CaseMetrics) => m.latencyMs],
    ["cost", ratchets.maxCostP95IncreasePct, (m: CaseMetrics) => m.usd],
  ] as const;
  return asked.flatMap(([measure, limit, pick]): Compared[] => {
    if (limit === undefined) return [];
    const before = p95Of(baseline, pick);
    const after = p95Of(candidate, pick);
    if (before === null || after === null)
      return [{ measure, skipped: "fewer than 20 cases on the baseline or on the run" }];
    if (before <= 0) return [{ measure, skipped: "the baseline's p95 is 0" }];
    return [{ measure, limit, before, after }];
  });
}

/** A measure that was compared: both p95 known, the baseline's above 0. */
const isCompared = (one: Compared): one is Extract<Compared, { readonly after: number }> =>
  "after" in one;

/** The ratchets a run went past against its baseline: none for a measure not compared. */
export function percentileBreachesOf(
  ratchets: PercentileRatchets,
  baseline: SuiteFigures,
  candidate: SuiteFigures,
): readonly PercentileBreach[] {
  return (
    comparedOf(ratchets, baseline, candidate)
      // Stryker disable next-line MethodExpression: equivalent: a measure not compared has no p95, its increase is NaN and never past a limit
      .filter(isCompared)
      .flatMap((one) => {
        const increasePct = ((one.after - one.before) / one.before) * 100;
        return increasePct > one.limit
          ? [
              {
                suite: candidate.suite,
                measure: one.measure,
                baseline: one.before,
                candidate: one.after,
                increasePct,
                limitPct: one.limit,
              },
            ]
          : [];
      })
  );
}

/** What the gate says of a ratchet it could not apply: an unknown p95 is never a pass or a failure, and is said. */
export function percentileNotesOf(
  ratchets: PercentileRatchets,
  baseline: SuiteFigures,
  candidate: SuiteFigures,
): readonly string[] {
  return comparedOf(ratchets, baseline, candidate).flatMap((one) =>
    "skipped" in one ? [`${candidate.suite}: p95 ${one.measure} not compared: ${one.skipped}`] : [],
  );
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
