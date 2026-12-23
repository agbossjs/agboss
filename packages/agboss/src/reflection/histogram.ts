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
 * The upper bound of the bucket the `quantile` (0..1) of the observations falls in, in ms; `null` when it falls in the open
 * last bucket, `undefined` when nothing was observed.
 */
export function percentileBoundMs(
  buckets: LatencyBuckets,
  quantile: number,
): number | null | undefined {
  const total = buckets.reduce((sum, count) => sum + count, 0);
  if (total === 0) return undefined;
  const wanted = Math.ceil(total * quantile);
  let seen = 0;
  for (const [index, count] of buckets.entries()) {
    seen += count;
    if (seen >= wanted) return LATENCY_BOUNDS_MS[index] ?? null;
  }
  return null;
}
