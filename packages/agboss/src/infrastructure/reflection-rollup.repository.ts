import type {
  ReflectionAnomalyFilter,
  ReflectionAnomalySample,
  ReflectionFeedbackDelta,
  ReflectionQueryFilter,
  ReflectionRollupBucket,
  ReflectionRollupDelta,
} from "./reflection-rollup-types.js";

export type * from "./reflection-rollup-types.js";

/**
 * Infrastructure (#1664): the `$0` structural telemetry that outlives `historyTtl` — counters per
 * `(tenant, bucket, width, workflow, build, profile, experiment, variant, shadow)` and a bounded reservoir of
 * anomaly samples. Every write is one atomic step: two instances adding to one bucket lose nothing,
 * and the reservoir of a `(tenant, workflow, bucketKind, experiment, variant, shadow flag)` never holds more than its ring size.
 * Listed in `@Application({ providers })`; the default is in memory. A store of your own proves itself
 * with `reflectionRollupContract` (`@agboss/core/testing/contracts`).
 */
export abstract class ReflectionRollupRepository {
  /** One round trip to the store: readiness (#300). */
  abstract ping(): Promise<void>;

  /**
   * Refuses, before it reads or writes anything, a delta that is no delta (`assertReflectionWrite`): a counter that is no whole
   * number from 0, a histogram of other than nine buckets, a width that is not positive, an Invalid Date, a node or an
   * error code named `__proto__`, `constructor` or `prototype`, a sample of another tenant, run, workflow or slice. Then, in one step:
   *
   * 1. refuses a run of an erased tree (`ExecutionError.Erased`), and one an unfinished erasure blocks (`ErasureInProgressError`);
   * 2. keeps `(tenantId, rootExecutionId, runPhase)` until `countedUntil`; when it is there already, the step ends: a run is
   *    counted exactly once however often its end is delivered;
   * 3. adds the delta to its bucket (created at zero), keeping the latest `expiresAt`, at most 200 names of nodes and of codes;
   * 4. with an `anomaly` and a ring size above `0`, adds the sample and trims its ring, oldest first.
   */
  abstract recordRunDelta(
    delta: ReflectionRollupDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void>;

  /** `recordRunDelta` for a feedback, refused alike: only the feedback counters add, and each call does. */
  abstract recordFeedbackDelta(
    delta: ReflectionFeedbackDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void>;

  /** The buckets the filter selects, by `bucketStartMs`, then tenant, width, workflow, build, profile, experiment, variant, shadow. */
  abstract queryBuckets(filter: ReflectionQueryFilter): Promise<readonly ReflectionRollupBucket[]>;

  /** The samples the filter selects, newest first, at most `limit` (`RangeError` for one that is no whole number from 1). */
  abstract listAnomalies(
    filter: ReflectionAnomalyFilter,
  ): Promise<readonly ReflectionAnomalySample[]>;

  /** The newest sample of an execution. */
  abstract findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ReflectionAnomalySample | undefined>;

  /**
   * Deletes the buckets and samples whose `expiresAt <= now` and the counted runs whose `countedUntil <= now`, at most `limit` rows
   * in all (`RangeError` for one that is no whole number from 1); how many. A sweep repeats it until it deletes less than `limit`.
   */
  abstract deleteExpiredBefore(now: Date, limit: number): Promise<number>;
}
