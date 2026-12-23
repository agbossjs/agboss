import type { Stratum } from "./statistics.js";

/**
 * What the evaluator reads of an arm (#1665): its runs by hour, as the reflection rollups (#1664) count them — the same
 * field names, so a rollup bucket is an `ObservedHour` as it is. A caller merges the buckets of one arm that share an hour
 * (builds and profiles of one variant) before it hands them over.
 */
export interface ObservedHour {
  readonly bucketStartMs: number;
  readonly totalRuns: number;
  readonly failedRuns: number;
  readonly toolSpinRuns: number;
  readonly guardrailBlockedRuns: number;
  /** Runs a framework hold stopped (an incompatible or faulty checkpoint). */
  readonly heldRuns: number;
  readonly stalledPauseRuns: number;
  /** Pauses opened minus closed in the hour: runs that may still end. */
  readonly openPausedRuns: number;
  readonly totalSpendMicros: number;
  /** Pure execution time (`endedAt − claimedAt`) by `LATENCY_EDGES_MS`; the queue wait, a cold start's, is never read. */
  readonly durationBuckets: readonly number[];
}

/** The upper edges of the latency histogram, in ms; the last bin is open. */
export const LATENCY_EDGES_MS: readonly number[] = [
  50, 200, 500, 1_000, 2_500, 5_000, 15_000, 60_000,
];

/** The edge an open last bin is read as: twice the last one. */
const OPEN_EDGE_MS = 2 * Math.max(...LATENCY_EDGES_MS);

/** The rate of a counter over the runs of `hours`: `0` with no runs. */
export const rateOf = (
  hours: readonly ObservedHour[],
  count: (hour: ObservedHour) => number,
): number => {
  const runs = hours.reduce((sum, hour) => sum + hour.totalRuns, 0);
  return runs === 0 ? 0 : hours.reduce((sum, hour) => sum + count(hour), 0) / runs;
};

/** The hours of a variant paired with control's, for one counter. */
export function strataOf(
  control: readonly ObservedHour[],
  variant: readonly ObservedHour[],
  count: (hour: ObservedHour) => number,
): Stratum[] {
  const controlByHour = new Map(control.map((hour) => [hour.bucketStartMs, hour]));
  return variant.flatMap((hour) => {
    const other = controlByHour.get(hour.bucketStartMs);
    return other === undefined
      ? []
      : [
          {
            controlRuns: other.totalRuns,
            controlEvents: count(other),
            variantRuns: hour.totalRuns,
            variantEvents: count(hour),
          },
        ];
  });
}

/** The p95 of the execution time of `hours`, as the upper edge of the bin the 95th percentile is in; `0` with no runs. */
export function p95DurationMs(hours: readonly ObservedHour[]): number {
  const bins = LATENCY_EDGES_MS.length + 1;
  const counts = Array.from({ length: bins }, (_, bin) =>
    hours.reduce((sum, hour) => sum + (hour.durationBuckets[bin] ?? 0), 0),
  );
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return 0;
  let seen = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    seen += counts[bin] ?? 0;
    if (seen >= 0.95 * total) return LATENCY_EDGES_MS[bin] ?? OPEN_EDGE_MS;
  }
  return OPEN_EDGE_MS;
}

export const countsOf = {
  failed: (hour: ObservedHour): number => hour.failedRuns,
  spin: (hour: ObservedHour): number => hour.toolSpinRuns,
  guardrailBlocked: (hour: ObservedHour): number => hour.guardrailBlockedRuns,
  stalledPause: (hour: ObservedHour): number => hour.stalledPauseRuns,
} as const;
