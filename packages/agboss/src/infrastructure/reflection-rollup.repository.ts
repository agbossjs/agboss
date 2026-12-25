import type {
  ReflectionAnomalyFilter,
  ReflectionAnomalySample,
  ReflectionFeedbackDelta,
  ReflectionQueryFilter,
  ReflectionRollupBucket,
  ReflectionRollupDelta,
} from "./reflection-rollup-types.js";
import type {
  ReflectionScoreClaim,
  ReflectionScoreClaimed,
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestClaimed,
  ReflectionScoreRequestUpdate,
  ReflectionScoreSettlement,
} from "./reflection-score-types.js";

export type * from "./reflection-rollup-types.js";
export type * from "./reflection-score-types.js";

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
   * number from 0, a histogram of other than seventeen buckets, a width that is not positive, an Invalid Date, a node or an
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

  /**
   * The buckets the filter selects, by `bucketStartMs`, then tenant, width, workflow, build, profile, experiment, variant, shadow.
   * A store checks what it reads, here and before it adds a delta: a kept histogram has `LATENCY_BOUNDS_MS.length + 1` counts, and
   * a row with any other number is unreadable, never cut or filled.
   */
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
   * Claims a run for one judge, before the judge's model is called. Refuses what is no claim (`assertReflectionScoreClaim`). Then,
   * in one step: refuses a run of an erased tree (`ExecutionError.Erased`) and one an unfinished erasure blocks, by the claim's own
   * thread and owner too (`ErasureInProgressError`); writes the row when there is none, or takes over a `claimed` one whose
   * `claimedUntil <= claimedAt`; a `claimed` row of the same `claimId` is its holder's, which goes on: it gets the new times, and no
   * attempt is counted; any other row stays as it is and is answered with its state. Of claims made at once one gets the run.
   */
  abstract claimScore(claim: ReflectionScoreClaim): Promise<ReflectionScoreClaimed>;

  /**
   * Ends a claim. Refuses what is no settlement (`assertReflectionScoreSettlement`). Then, in one step: refuses an erased tree and
   * blocked keys, those of the row included, as `claimScore` does; `false`, and nothing written, when the row is gone, is settled, or
   * is another claim's; else keeps the state, the verdict and the spend — or deletes a `released` row — and adds the delta to its bucket.
   */
  abstract settleScore(settlement: ReflectionScoreSettlement): Promise<boolean>;

  /**
   * Claims the key of a `scoreSample`. Refuses what is no claim (`assertReflectionScoreRequestClaim`). Then, in one step: refuses a
   * tenant an unfinished erasure blocks (`ErasureInProgressError`); writes the row when there is none, or takes over one of the same
   * `requestHash` without a report whose `claimedUntil <= claimedAt`, keeping its spend; any other row stays and is answered.
   */
  abstract claimScoreRequest(
    claim: ReflectionScoreRequestClaim,
  ): Promise<ReflectionScoreRequestClaimed>;

  /**
   * Prolongs the claim of a key with what was spent, or ends it with its report. Refuses what is no update
   * (`assertReflectionScoreRequestUpdate`). Then, in one step: refuses a blocked tenant; `false`, and nothing written, when the row is
   * gone, has its report, or is another claim's; the row lives at least as long as its claim.
   */
  abstract updateScoreRequest(update: ReflectionScoreRequestUpdate): Promise<boolean>;

  /**
   * Deletes the buckets, samples, scores and score requests whose `expiresAt <= now` and the counted runs whose `countedUntil <= now`, at most `limit` rows
   * in all (`RangeError` for one that is no whole number from 1); how many. A sweep repeats it until it deletes less than `limit`.
   */
  abstract deleteExpiredBefore(now: Date, limit: number): Promise<number>;
}
