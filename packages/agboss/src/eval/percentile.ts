/** The `p`th percentile of `values` (nearest rank); none for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}

/** How many samples each percentile needs before it is reported (#1550): below it the percentile is unknown, never extrapolated. */
export const MIN_SAMPLES = { p50: 10, p95: 20, p99: 100 } as const;

/** The p50, p95 and p99 of one measure: `null` where the samples are too few for that percentile. */
export interface PercentileTriplet {
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
}

/** A triplet with the number of samples it was read from (#1550). */
export interface PercentilesOf extends PercentileTriplet {
  readonly sampleCount: number;
}

/**
 * The p50, p95 and p99 of `values` (nearest rank), each `null` while `values` has fewer samples than
 * `MIN_SAMPLES` asks for it (10, 20 and 100): a tail read from a handful of runs is a guess.
 */
export function percentilesOf(values: readonly number[]): PercentilesOf {
  const n = values.length;
  return {
    p50: n >= MIN_SAMPLES.p50 ? percentile(values, 50) : null,
    p95: n >= MIN_SAMPLES.p95 ? percentile(values, 95) : null,
    p99: n >= MIN_SAMPLES.p99 ? percentile(values, 99) : null,
    sampleCount: n,
  };
}
