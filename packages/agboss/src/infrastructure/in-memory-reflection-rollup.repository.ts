import { Injectable } from "../components/decorators.js";
import { erasing } from "./in-memory-erase.js";
import type { WrittenTree } from "./erasure-write.js";
import { erasedReflection } from "./in-memory-erase-reflection.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import { refusedIfBlockedInMemory, refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { inMemoryProbing, reflectionRows } from "./in-memory-tree-probe.js";
import { stepOf } from "./in-memory-step.js";
import { REFLECTION_DATA_MAP } from "./reflection-data-map.js";
import { bucketOfDelta, feedbackAsBucketDelta, mergedBucket } from "./reflection-rollup-merge.js";
import { assertReflectionLimit, assertReflectionWrite } from "./reflection-rollup-check.js";
import { compareBuckets, newestFirst, sharesRing, surplusOf } from "./reflection-rollup-order.js";
import { selectsAnomaly, selectsBucket } from "./reflection-rollup-filter.js";
import {
  ReflectionRollupRepository,
  type ReflectionAnomalyFilter,
  type ReflectionAnomalySample,
  type ReflectionBucketDelta,
  type ReflectionFeedbackDelta,
  type ReflectionQueryFilter,
  type ReflectionRollupBucket,
  type ReflectionRollupDelta,
} from "./reflection-rollup.repository.js";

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
 * The built-in default: the rollups in this instance's memory — every write is one synchronous
 * step, so it is atomic. The instances of one test share it.
 */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryReflectionRollupRepository extends ReflectionRollupRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = REFLECTION_DATA_MAP;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  recordRunDelta(delta: ReflectionRollupDelta, anomaly?: ReflectionAnomalySample): Promise<void> {
    return stepOf(() => {
      assertReflectionWrite(delta, anomaly);
      this.#refuseErased(delta, anomaly);
      if (this.#isFirst(delta)) this.#add(delta, anomaly);
    });
  }

  recordFeedbackDelta(
    delta: ReflectionFeedbackDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void> {
    return stepOf(() => {
      assertReflectionWrite(delta, anomaly);
      this.#refuseErased(delta, anomaly);
      this.#add(feedbackAsBucketDelta(delta), anomaly);
    });
  }

  queryBuckets(filter: ReflectionQueryFilter): Promise<readonly ReflectionRollupBucket[]> {
    return stepOf(() =>
      [...this.database.reflectionBuckets.values()]
        .filter((bucket) => selectsBucket(filter, bucket))
        .sort(compareBuckets),
    );
  }

  listAnomalies(filter: ReflectionAnomalyFilter): Promise<readonly ReflectionAnomalySample[]> {
    return stepOf(() => {
      assertReflectionLimit(filter.limit);
      return [...this.database.reflectionAnomalies.values()]
        .filter((sample) => selectsAnomaly(filter, sample))
        .sort(newestFirst)
        .slice(0, filter.limit);
    });
  }

  findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ReflectionAnomalySample | undefined> {
    return stepOf(() =>
      [...this.database.reflectionAnomalies.values()]
        .filter((sample) => sample.tenantId === tenantId && sample.executionId === executionId)
        .sort(newestFirst)
        .at(0),
    );
  }

  deleteExpiredBefore(now: Date, limit: number): Promise<number> {
    return stepOf(() => {
      assertReflectionLimit(limit);
      let left = limit;
      const { reflectionBuckets, reflectionAnomalies, reflectionCountedRuns } = this.database;
      for (const rows of [reflectionBuckets, reflectionAnomalies, reflectionCountedRuns]) {
        const expired = [...rows]
          .filter(([, row]) => row.expiresAt.getTime() <= now.getTime())
          .sort(([, a], [, b]) => a.expiresAt.getTime() - b.expiresAt.getTime())
          .slice(0, left);
        for (const [key] of expired) rows.delete(key);
        left -= expired.length;
      }
      return limit - left;
    });
  }

  /** The tree's terminal fence, then the unfinished erasures: a late writer writes nothing behind either (#1664). */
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

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedReflection);

  /** Whether the store holds data of a tree (#1689): asked before its fence row goes. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, reflectionRows);
}
