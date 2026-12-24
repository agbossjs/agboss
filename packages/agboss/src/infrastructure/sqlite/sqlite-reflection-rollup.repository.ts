import { Injectable } from "../../components/decorators.js";
import type { DataMap } from "../data-map.js";
import type { WrittenTree } from "../erasure-write.js";
import { REFLECTION_DATA_MAP } from "../reflection-data-map.js";
import { addedMetrics, feedbackAsBucketDelta, NO_METRICS } from "../reflection-rollup-merge.js";
import { assertReflectionLimit, assertReflectionWrite } from "../reflection-rollup-check.js";
import {
  ReflectionRollupRepository,
  type ReflectionAnomalyFilter,
  type ReflectionAnomalySample,
  type ReflectionBucketDelta,
  type ReflectionFeedbackDelta,
  type ReflectionQueryFilter,
  type ReflectionRollupBucket,
  type ReflectionRollupDelta,
} from "../reflection-rollup.repository.js";
import { refusedIfBlocked } from "./sqlite-erasure-claim.js";
import { refusedIfGone } from "./sqlite-erasure-late.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { answerOf } from "./sqlite-a2a-task-rows.js";
import { anomalyWhere, bucketWhere } from "./sqlite-reflection-queries.js";
import {
  anomalyColumns,
  anomalyOfRow,
  bucketKeyColumns,
  bucketOfRow,
  INSERT_ANOMALY,
} from "./sqlite-reflection-rows.js";

const BUCKET_KEY =
  "tenant_id = ? AND bucket_start_ms = ? AND bucket_width_ms = ? AND workflow = ? AND build_id = ? AND profile = ? AND experiment_id = ? AND variant_id = ? AND is_shadow = ?";

/** What a sweep empties, in this order. */
const EXPIRING_TABLES = [
  "agboss_reflection_rollups",
  "agboss_reflection_anomalies",
  "agboss_reflection_counted_runs",
] as const;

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
    return answerOf(() => {
      assertReflectionWrite(delta, anomaly);
      this.connection.transaction(() => {
        this.#refuseErased(delta, anomaly);
        if (this.#isFirst(delta)) this.#write(delta, anomaly);
      });
    });
  }

  recordFeedbackDelta(
    delta: ReflectionFeedbackDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void> {
    return answerOf(() => {
      assertReflectionWrite(delta, anomaly);
      this.connection.transaction(() => {
        this.#refuseErased(delta, anomaly);
        this.#write(feedbackAsBucketDelta(delta), anomaly);
      });
    });
  }

  queryBuckets(filter: ReflectionQueryFilter): Promise<readonly ReflectionRollupBucket[]> {
    const where = bucketWhere(filter);
    return answerOf(() =>
      this.connection.database
        .prepare(
          `SELECT * FROM agboss_reflection_rollups WHERE ${where.sql}
           ORDER BY bucket_start_ms, tenant_id, bucket_width_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow`,
        )
        .all(...where.values)
        .map(bucketOfRow),
    );
  }

  listAnomalies(filter: ReflectionAnomalyFilter): Promise<readonly ReflectionAnomalySample[]> {
    const where = anomalyWhere(filter);
    return answerOf(() => {
      assertReflectionLimit(filter.limit);
      return this.connection.database
        .prepare(
          `SELECT * FROM agboss_reflection_anomalies WHERE ${where.sql}
           ORDER BY recorded_at DESC, anomaly_id DESC LIMIT ?`,
        )
        .all(...where.values, filter.limit)
        .map(anomalyOfRow);
    });
  }

  findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ReflectionAnomalySample | undefined> {
    return answerOf(() => {
      const row = this.connection.database
        .prepare(
          `SELECT * FROM agboss_reflection_anomalies WHERE tenant_id = ? AND execution_id = ?
           ORDER BY recorded_at DESC, anomaly_id DESC LIMIT 1`,
        )
        .get(tenantId, executionId);
      return row === undefined ? undefined : anomalyOfRow(row);
    });
  }

  deleteExpiredBefore(now: Date, limit: number): Promise<number> {
    return answerOf(() => {
      assertReflectionLimit(limit);
      return this.connection.transaction(() =>
        EXPIRING_TABLES.reduce(
          (deleted, table) => deleted + this.#deleteExpired(table, now.getTime(), limit - deleted),
          0,
        ),
      );
    });
  }

  /** Deletes the `limit` earliest expired rows of `table`; how many. */
  #deleteExpired(table: string, at: number, limit: number): number {
    if (limit <= 0) return 0;
    const { changes } = this.connection.database
      .prepare(
        `DELETE FROM ${table} WHERE rowid IN
           (SELECT rowid FROM ${table} WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
      )
      .run(at, limit);
    return Number(changes);
  }

  /** The tree's terminal fence, then the unfinished erasures: a late writer writes nothing behind either (#1664). */
  #refuseErased(tree: WrittenTree, anomaly: ReflectionAnomalySample | undefined): void {
    refusedIfGone(this.connection.database, tree, "recordReflection");
    refusedIfBlocked(this.connection.database, tree, anomaly);
  }

  /** Whether the run was not counted in its phase yet; it is from this transaction on. */
  #isFirst({ tenantId, rootExecutionId, runPhase, countedUntil }: ReflectionRollupDelta): boolean {
    const { changes } = this.connection.database
      .prepare(
        `INSERT INTO agboss_reflection_counted_runs (tenant_id, execution_id, run_phase, expires_at)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(tenantId, rootExecutionId, runPhase, countedUntil.getTime());
    return Number(changes) === 1;
  }

  /** The delta into its bucket and the sample into its ring, in the transaction the caller holds. */
  #write(delta: ReflectionBucketDelta, anomaly: ReflectionAnomalySample | undefined): void {
    this.#add(delta);
    if (anomaly !== undefined && delta.anomalyReservoirPerBucket > 0)
      this.#keep(anomaly, delta.anomalyReservoirPerBucket);
  }

  /** Adds the delta to its bucket's counters, read and written in the transaction the caller holds. */
  #add(delta: ReflectionBucketDelta): void {
    const { database } = this.connection;
    const key = bucketKeyColumns(delta);
    const row = database
      .prepare(`SELECT * FROM agboss_reflection_rollups WHERE ${BUCKET_KEY}`)
      .get(...key);
    const kept = row === undefined ? undefined : bucketOfRow(row);
    const expiresAt = Math.max(kept?.expiresAt.getTime() ?? 0, delta.expiresAt.getTime());
    database
      .prepare(
        `INSERT OR REPLACE INTO agboss_reflection_rollups
           (tenant_id, bucket_start_ms, bucket_width_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow,
            metrics, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...key, JSON.stringify(addedMetrics(kept ?? NO_METRICS, delta.metrics)), expiresAt);
  }

  /** Writes the sample and deletes the oldest beyond `size` of its ring: its tenant, workflow, kind and slice. */
  #keep(sample: ReflectionAnomalySample, size: number): void {
    const { database } = this.connection;
    database.prepare(INSERT_ANOMALY).run(...anomalyColumns(sample));
    database
      .prepare(
        `DELETE FROM agboss_reflection_anomalies WHERE tenant_id = ? AND anomaly_id IN
           (SELECT anomaly_id FROM agboss_reflection_anomalies
            WHERE tenant_id = ? AND workflow = ? AND bucket_kind = ?
              AND COALESCE(experiment_id, '') = ? AND COALESCE(variant_id, '') = ? AND is_shadow = ?
            ORDER BY recorded_at DESC, anomaly_id DESC LIMIT -1 OFFSET ?)`,
      )
      .run(
        sample.tenantId,
        ...[sample.tenantId, sample.workflow, sample.bucketKind],
        ...[
          sample.experimentId ?? "",
          sample.variantId ?? "",
          sample.isShadowDryRun === true ? 1 : 0,
        ],
        size,
      );
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, REFLECTION_DATA_MAP);

  /** Whether the store holds data of a tree (#1689): asked before its fence row goes. */
  readonly holdsDataOf = probingOn(() => this.connection, REFLECTION_DATA_MAP);
}

sqliteImplementation(SqliteReflectionRollupRepository);
