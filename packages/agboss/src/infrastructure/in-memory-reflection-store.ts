import type { WrittenTree } from "./erasure-write.js";
import { refusedIfBlockedInMemory, refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import {
  claimedRequestInMemory,
  updatedRequestInMemory,
} from "./in-memory-reflection-score-requests.js";
import { claimedScoreInMemory, settledScoreInMemory } from "./in-memory-reflection-scores.js";
import { bucketOfDelta, feedbackAsBucketDelta, mergedBucket } from "./reflection-rollup-merge.js";
import { assertReflectionLimit, assertReflectionWrite } from "./reflection-rollup-check.js";
import { compareBuckets, newestFirst, sharesRing, surplusOf } from "./reflection-rollup-order.js";
import { selectsAnomaly, selectsBucket } from "./reflection-rollup-filter.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import type {
  ReflectionAnomalyFilter,
  ReflectionAnomalySample,
  ReflectionBucketDelta,
  ReflectionFeedbackDelta,
  ReflectionQueryFilter,
  ReflectionRollupBucket,
  ReflectionRollupDelta,
  ReflectionScoreClaim,
  ReflectionScoreClaimed,
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestClaimed,
  ReflectionScoreRequestUpdate,
  ReflectionScoreSettlement,
} from "./reflection-rollup.repository.js";

export { erasedReflection } from "./in-memory-erase-reflection.js";

/** A bucket's key in the in-memory map: the primary key's columns. */
export const bucketKeyOf = (key: ReflectionBucketDelta | ReflectionRollupBucket): string =>
  JSON.stringify([
    key.tenantId,
    key.bucketStartMs,
    key.bucketWidthMs,
    key.workflow,
    key.buildId,
    key.profile,
    key.experimentId,
    key.variantId,
    key.isShadowDryRun,
  ]);

/** A sample's key in the in-memory map: its primary key. */
const anomalyKeyOf = (tenantId: string, anomalyId: string): string =>
  JSON.stringify([tenantId, anomalyId]);

/**
 * What `InMemoryReflectionRollupRepository` does on the instance's memory (#1664), loaded with the first delta or read, never with the root
 * entry. Every method is one synchronous step, so it is atomic.
 */
export class InMemoryReflectionStore {
  constructor(private readonly database: InMemoryDatabase) {}

  recordRunDelta(delta: ReflectionRollupDelta, anomaly?: ReflectionAnomalySample): void {
    assertReflectionWrite(delta, anomaly);
    this.#refuseErased(delta, anomaly);
    if (this.#isFirst(delta)) this.#add(delta, anomaly);
  }

  recordFeedbackDelta(delta: ReflectionFeedbackDelta, anomaly?: ReflectionAnomalySample): void {
    assertReflectionWrite(delta, anomaly);
    this.#refuseErased(delta, anomaly);
    this.#add(feedbackAsBucketDelta(delta), anomaly);
  }

  queryBuckets(filter: ReflectionQueryFilter): readonly ReflectionRollupBucket[] {
    return [...this.database.reflectionBuckets.values()]
      .filter((bucket) => selectsBucket(filter, bucket))
      .sort(compareBuckets);
  }

  listAnomalies(filter: ReflectionAnomalyFilter): readonly ReflectionAnomalySample[] {
    assertReflectionLimit(filter.limit);
    return [...this.database.reflectionAnomalies.values()]
      .filter((sample) => selectsAnomaly(filter, sample))
      .sort(newestFirst)
      .slice(0, filter.limit);
  }

  findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): ReflectionAnomalySample | undefined {
    return [...this.database.reflectionAnomalies.values()]
      .filter((sample) => sample.tenantId === tenantId && sample.executionId === executionId)
      .sort(newestFirst)
      .at(0);
  }

  claimScore(claim: ReflectionScoreClaim): ReflectionScoreClaimed {
    return claimedScoreInMemory(this.database, claim);
  }

  settleScore(settlement: ReflectionScoreSettlement): boolean {
    const isSettled = settledScoreInMemory(this.database, settlement);
    if (isSettled && settlement.delta !== undefined) this.#add(settlement.delta, undefined);
    return isSettled;
  }

  claimScoreRequest(claim: ReflectionScoreRequestClaim): ReflectionScoreRequestClaimed {
    return claimedRequestInMemory(this.database, claim);
  }

  updateScoreRequest(update: ReflectionScoreRequestUpdate): boolean {
    return updatedRequestInMemory(this.database, update);
  }

  deleteExpiredBefore(now: Date, limit: number): number {
    assertReflectionLimit(limit);
    let left = limit;
    const { database } = this;
    for (const rows of [
      database.reflectionBuckets,
      database.reflectionAnomalies,
      database.reflectionCountedRuns,
      database.reflectionScores,
      database.reflectionScoreRequests,
    ]) {
      const expired = [...rows]
        .filter(([, row]) => row.expiresAt.getTime() <= now.getTime())
        .sort(([, a], [, b]) => a.expiresAt.getTime() - b.expiresAt.getTime())
        .slice(0, left);
      for (const [key] of expired) rows.delete(key);
      left -= expired.length;
    }
    return limit - left;
  }

  /** The tree's terminal fence or its collection (#1689), then the unfinished erasures: a late writer writes nothing behind either (#1664). */
  #refuseErased(tree: WrittenTree, anomaly: ReflectionAnomalySample | undefined): void {
    refusedIfGoneInMemory(this.database, tree, "recordReflection");
    refusedIfBlockedInMemory(this.database, tree, anomaly);
  }

  /** Whether the run was not counted in its phase yet; it is from now on. */
  #isFirst({ tenantId, rootExecutionId, runPhase, countedUntil }: ReflectionRollupDelta): boolean {
    const { reflectionCountedRuns } = this.database;
    const key = JSON.stringify([tenantId, rootExecutionId, runPhase]);
    if (reflectionCountedRuns.has(key)) return false;
    reflectionCountedRuns.set(key, { tenantId, rootExecutionId, expiresAt: countedUntil });
    return true;
  }

  /** Adds the delta to its bucket, and its sample to its ring. */
  #add(delta: ReflectionBucketDelta, anomaly: ReflectionAnomalySample | undefined): void {
    const key = bucketKeyOf(delta);
    const kept = this.database.reflectionBuckets.get(key);
    this.database.reflectionBuckets.set(
      key,
      kept === undefined ? bucketOfDelta(delta) : mergedBucket(kept, delta),
    );
    if (anomaly !== undefined && delta.anomalyReservoirPerBucket > 0)
      this.#keep(anomaly, delta.anomalyReservoirPerBucket);
  }

  /** Adds the sample (one id is one sample) and trims its ring to its `size` newest. */
  #keep(sample: ReflectionAnomalySample, size: number): void {
    const { reflectionAnomalies } = this.database;
    reflectionAnomalies.set(anomalyKeyOf(sample.tenantId, sample.anomalyId), {
      ...sample,
      isShadowDryRun: sample.isShadowDryRun === true,
    });
    const ring = [...reflectionAnomalies.values()].filter((one) => sharesRing(one, sample));
    for (const anomalyId of surplusOf(ring, size))
      reflectionAnomalies.delete(anomalyKeyOf(sample.tenantId, anomalyId));
  }
}
