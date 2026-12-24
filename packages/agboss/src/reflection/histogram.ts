import type { LatencyBuckets } from "../infrastructure/reflection-rollup-types.js";

/** The fixed latency histogram of the reflection rollups (#1664): nine buckets, an upper bound inclusive, the last open. */

/** The upper bounds of the first eight buckets, in milliseconds; the ninth holds everything above. */
export const LATENCY_BOUNDS_MS: readonly number[] = [50, 200, 500, 1000, 2500, 5000, 15000, 60000];

/** The bucket a duration falls in; a negative or non-finite time (a clock that went back) is in the first. */
export function latencyIndexOf(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const found = LATENCY_BOUNDS_MS.findIndex((bound) => ms <= bound);
  return found === -1 ? LATENCY_BOUNDS_MS.length : found;
}

/** A duration as a rollup keeps it: a negative or non-finite one (a clock that went back) and one nobody knows is `0`. */
export const durationOf = (ms = 0): number => (Number.isFinite(ms) && ms > 0 ? ms : 0);

/** A histogram with one observation of `ms`. */
export function latencyBucketsOf(ms: number): LatencyBuckets {
  const counts = [0, 0, 0, 0, 0, 0, 0, 0, 0] as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  counts[latencyIndexOf(ms)] = 1;
  return counts;
}

/**
 * The `quantile` (0..1) of the observations in ms, read off the histogram: linear inside the bucket it falls in, rounded to a
 * millisecond. In the open last bucket it is that bucket's lower bound — a cap nobody measured is never invented — and `0`
 * when nothing was observed.
 */
export function percentileMs(buckets: LatencyBuckets, quantile: number): number {
  const wanted = quantile * buckets.reduce((sum, count) => sum + count, 0);
  let before = 0;
  for (const [index, count] of buckets.entries()) {
    if (count > 0 && before + count >= wanted) {
      const low = LATENCY_BOUNDS_MS[index - 1] ?? 0;
      const high = LATENCY_BOUNDS_MS[index] ?? low;
      return Math.round(low + ((wanted - before) / count) * (high - low));
    }
    before += count;
  }
  return 0;
}
