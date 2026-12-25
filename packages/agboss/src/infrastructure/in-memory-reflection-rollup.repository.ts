import { Injectable } from "../components/decorators.js";
import { lazyLoad } from "./clock.js";
import type { ErasureTarget, StoreErasure } from "./execution-erasure.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import type { InMemoryReflectionStore } from "./in-memory-reflection-store.js";
import { inMemoryProbing, reflectionRows } from "./in-memory-tree-probe.js";
import { REFLECTION_DATA_MAP } from "./reflection-data-map.js";
import {
  ReflectionRollupRepository,
  type ReflectionAnomalyFilter,
  type ReflectionAnomalySample,
  type ReflectionFeedbackDelta,
  type ReflectionQueryFilter,
  type ReflectionRollupBucket,
  type ReflectionRollupDelta,
  type ReflectionScoreClaim,
  type ReflectionScoreClaimed,
  type ReflectionScoreRequestClaim,
  type ReflectionScoreRequestClaimed,
  type ReflectionScoreRequestUpdate,
  type ReflectionScoreSettlement,
} from "./reflection-rollup.repository.js";

/** What the store does, loaded with its first delta or read. */
const loaded = () => lazyLoad(import("./in-memory-reflection-store.js"));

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
    return this.#step((store) => {
      store.recordRunDelta(delta, anomaly);
    });
  }

  recordFeedbackDelta(
    delta: ReflectionFeedbackDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void> {
    return this.#step((store) => {
      store.recordFeedbackDelta(delta, anomaly);
    });
  }

  queryBuckets(filter: ReflectionQueryFilter): Promise<readonly ReflectionRollupBucket[]> {
    return this.#step((store) => store.queryBuckets(filter));
  }

  listAnomalies(filter: ReflectionAnomalyFilter): Promise<readonly ReflectionAnomalySample[]> {
    return this.#step((store) => store.listAnomalies(filter));
  }

  findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ReflectionAnomalySample | undefined> {
    return this.#step((store) => store.findAnomalyByExecutionId(tenantId, executionId));
  }

  claimScore(claim: ReflectionScoreClaim): Promise<ReflectionScoreClaimed> {
    return this.#step((store) => store.claimScore(claim));
  }

  settleScore(settlement: ReflectionScoreSettlement): Promise<boolean> {
    return this.#step((store) => store.settleScore(settlement));
  }

  claimScoreRequest(claim: ReflectionScoreRequestClaim): Promise<ReflectionScoreRequestClaimed> {
    return this.#step((store) => store.claimScoreRequest(claim));
  }

  updateScoreRequest(update: ReflectionScoreRequestUpdate): Promise<boolean> {
    return this.#step((store) => store.updateScoreRequest(update));
  }

  deleteExpiredBefore(now: Date, limit: number): Promise<number> {
    return this.#step((store) => store.deleteExpiredBefore(now, limit));
  }

  /** One synchronous step of the store, once its module is there. */
  async #step<T>(work: (store: InMemoryReflectionStore) => T): Promise<T> {
    const { InMemoryReflectionStore: Store } = await loaded();
    return work(new Store(this.database));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = async ({ scope }: ErasureTarget): Promise<StoreErasure> =>
    (await loaded()).erasedReflection(this.database, scope);

  /** Whether the store holds data of a tree (#1689): asked before its fence row goes. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, reflectionRows);
}
