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
 * and the reservoir of a `(tenant, workflow, bucketKind)` never holds more than its ring size.
 * Listed in `@Application({ providers })`; the default is in memory. A store of your own proves itself
 * with `reflectionRollupContract` (`@agboss/core/testing/contracts`).
 */
export abstract class ReflectionRollupRepository {
  /** One round trip to the store: readiness (#300). */
  abstract ping(): Promise<void>;

  /**
   * Refuses, before it reads or writes anything, a delta that is no delta (`assertReflectionWrite`): a negative, `NaN` or
   * infinite counter, a histogram of other than nine buckets, a width that is not positive, an Invalid Date, a node or an
   * error code named `__proto__`, `constructor` or `prototype`. Then
   * adds the delta to its bucket (created at zero), keeping the latest `expiresAt`, and — with an
   * `anomaly` and a ring size above `0` — adds the sample and trims its ring, oldest first, in the same step.
   */
  abstract recordRunDelta(
    delta: ReflectionRollupDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void>;

  /** `recordRunDelta` for a feedback, refused alike: only the feedback counters add. */
  abstract recordFeedbackDelta(
    delta: ReflectionFeedbackDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void>;

  /** The buckets the filter selects, by `bucketStartMs`, then tenant, width, workflow, build, profile, experiment, variant, shadow. */
  abstract queryBuckets(filter: ReflectionQueryFilter): Promise<readonly ReflectionRollupBucket[]>;

  /** The samples the filter selects, newest first, at most `limit`. */
  abstract listAnomalies(
    filter: ReflectionAnomalyFilter,
  ): Promise<readonly ReflectionAnomalySample[]>;

  /** The newest sample of an execution. */
  abstract findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ReflectionAnomalySample | undefined>;

  /** Deletes buckets and samples whose `expiresAt <= now`, at most `limit` rows in all; how many. */
  abstract deleteExpiredBefore(now: Date, limit: number): Promise<number>;
}
