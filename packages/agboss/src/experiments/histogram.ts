import { LATENCY_BOUNDS_MS } from "../infrastructure/reflection-rollup-merge.js";
import { percentileMs } from "../reflection/histogram.js";

/**
 * The execution times of an arm (#1665) as the reflection rollups (#1664) count them: the bins of `LATENCY_BOUNDS_MS`, the last one
 * open, and the percentile both features share.
 */

/** The lower edge of each bin, in ms. */
const EDGES_MS: readonly number[] = [0, ...LATENCY_BOUNDS_MS];

/** The longest time a rollup tells from a longer one: what is above it is not known. */
export const KNOWN_TO_MS = Math.max(...EDGES_MS);

const OPEN_BIN = EDGES_MS.length - 1;

/** The bins of several histograms added up. */
export const addedBins = (histograms: readonly (readonly number[])[]): number[] =>
  EDGES_MS.map((_, bin) => histograms.reduce((sum, bins) => sum + (bins[bin] ?? 0), 0));

/** The p95 of `bins`, interpolated inside its bin; `KNOWN_TO_MS` in the open last bin, `0` with no runs. */
export const p95DurationMs = (bins: readonly number[]): number => percentileMs(bins, 0.95);

/**
 * Whether the p95 of `runs` runs is known: a run no bin counts has a time nobody recorded and may have taken any, so it is taken for
 * one of the open bin. A p95 there is only known to be over `KNOWN_TO_MS`, and none is known of no runs.
 */
export const isP95Known = (bins: readonly number[], runs: number): boolean => {
  const timed = bins.reduce((sum, count) => sum + count, 0);
  const all = addedBins([bins]).map((count, bin) =>
    bin === OPEN_BIN ? count + Math.max(0, runs - timed) : count,
  );
  return runs > 0 && p95DurationMs(all) < KNOWN_TO_MS;
};

/** How many runs of `bins` surely took `limitMs` or longer: the ones of the bins that begin there or later. */
export const runsOver = (bins: readonly number[], limitMs: number): number =>
  EDGES_MS.reduce((sum, low, bin) => (low >= limitMs ? sum + (bins[bin] ?? 0) : sum), 0);
