import { MIN_SAMPLES } from "../eval/percentile.js";
import type { ExpectationSource, StartExpectationStats } from "./expected-bounds.js";

/** The file `agboss executions stats` writes (#1550), read back by `check --stats` and `describe --stats`. */

/** The marker of an exported stats file, so a reader knows it by its content. */
export const EXPECTATION_STATS_KIND = "agboss.expectation-stats";
export const EXPECTATION_STATS_SCHEMA = 1;

/**
 * What `agboss executions stats` writes (#1550): the stats and where they came from — no tenant id, no
 * execution id, no value of an execution.
 */
export interface ExpectationStatsSnapshot {
  readonly kind: typeof EXPECTATION_STATS_KIND;
  readonly schema: typeof EXPECTATION_STATS_SCHEMA;
  readonly application: string;
  readonly generatedAt: string;
  readonly source: ExpectationSource;
  /** The snapshot hash of the assembly that exported it (the `current` build), when it knew one. */
  readonly snapshotHash?: string;
  readonly minSamples: typeof MIN_SAMPLES;
  readonly stats: readonly StartExpectationStats[];
}

/** The snapshot of `stats`. */
export const expectationSnapshotOf = (parts: {
  readonly application: string;
  readonly generatedAt: Date;
  readonly source: ExpectationSource;
  readonly snapshotHash?: string | undefined;
  readonly stats: readonly StartExpectationStats[];
}): ExpectationStatsSnapshot => ({
  kind: EXPECTATION_STATS_KIND,
  schema: EXPECTATION_STATS_SCHEMA,
  application: parts.application,
  generatedAt: parts.generatedAt.toISOString(),
  source: parts.source,
  ...(parts.snapshotHash === undefined ? {} : { snapshotHash: parts.snapshotHash }),
  minSamples: MIN_SAMPLES,
  stats: parts.stats,
});
