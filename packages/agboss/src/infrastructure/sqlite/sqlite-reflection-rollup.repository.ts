import { Injectable } from "../../components/decorators.js";
import { lazyLoad } from "../clock.js";
import type { DataMap } from "../data-map.js";
import { REFLECTION_DATA_MAP } from "../reflection-data-map.js";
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
} from "../reflection-rollup.repository.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import type { SqliteReflectionStore } from "./sqlite-reflection-store.js";

/**
 * `ReflectionRollupRepository` on the application's SQLite file (#1664). A run's delta — the erasure's fences, the row that counts
 * the run once, the bucket's read, merge and write, the sample and its ring's trim — is one `BEGIN IMMEDIATE` transaction, so
 * two instances adding to one bucket lose nothing and a ring never overshoots its size. Needs the
 * application's `SqliteDriver` storage.
 */
@Injectable({ deps: [SqliteConnection] })
export class SqliteReflectionRollupRepository extends ReflectionRollupRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = REFLECTION_DATA_MAP;

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  recordRunDelta(delta: ReflectionRollupDelta, anomaly?: ReflectionAnomalySample): Promise<void> {
    return this.#served((store) => {
      store.recordRunDelta(delta, anomaly);
    });
  }

  recordFeedbackDelta(
    delta: ReflectionFeedbackDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void> {
    return this.#served((store) => {
      store.recordFeedbackDelta(delta, anomaly);
    });
  }

  queryBuckets(filter: ReflectionQueryFilter): Promise<readonly ReflectionRollupBucket[]> {
    return this.#served((store) => store.queryBuckets(filter));
  }

  listAnomalies(filter: ReflectionAnomalyFilter): Promise<readonly ReflectionAnomalySample[]> {
    return this.#served((store) => store.listAnomalies(filter));
  }

  findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ReflectionAnomalySample | undefined> {
    return this.#served((store) => store.findAnomalyByExecutionId(tenantId, executionId));
  }

  claimScore(claim: ReflectionScoreClaim): Promise<ReflectionScoreClaimed> {
    return this.#served((store) => store.claimScore(claim));
  }

  settleScore(settlement: ReflectionScoreSettlement): Promise<boolean> {
    return this.#served((store) => store.settleScore(settlement));
  }

  claimScoreRequest(claim: ReflectionScoreRequestClaim): Promise<ReflectionScoreRequestClaimed> {
    return this.#served((store) => store.claimScoreRequest(claim));
  }

  updateScoreRequest(update: ReflectionScoreRequestUpdate): Promise<boolean> {
    return this.#served((store) => store.updateScoreRequest(update));
  }

  deleteExpiredBefore(now: Date, limit: number): Promise<number> {
    return this.#served((store) => store.deleteExpiredBefore(now, limit));
  }

  /** `work` on the file, served where it runs: the statements come after the load of their module (#1317). */
  async #served<T>(work: (store: SqliteReflectionStore) => T): Promise<Awaited<T>> {
    const { SqliteReflectionStore: Store } = await lazyLoad(import("./sqlite-reflection-store.js"));
    return this.connection.serve(() => work(new Store(this.connection)));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, REFLECTION_DATA_MAP);

  /** Whether the store holds data of a tree (#1689): asked before its fence row goes. */
  readonly holdsDataOf = probingOn(() => this.connection, REFLECTION_DATA_MAP);
}

sqliteImplementation(SqliteReflectionRollupRepository);
