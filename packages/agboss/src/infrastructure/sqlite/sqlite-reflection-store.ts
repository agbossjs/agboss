import type { WrittenTree } from "../erasure-write.js";
import { feedbackAsBucketDelta } from "../reflection-rollup-merge.js";
import {
  assertReflectionLimit,
  assertReflectionScoreClaim,
  assertReflectionScoreSettlement,
  assertReflectionWrite,
} from "../reflection-rollup-check.js";
import {
  assertReflectionScoreRequestClaim,
  assertReflectionScoreRequestUpdate,
} from "../reflection-score-request-check.js";
import { refusedIfBlocked } from "./sqlite-erasure-claim.js";
import { refusedIfGone } from "./sqlite-erasure-late.js";
import { claimedRequest, updatedRequest } from "./sqlite-reflection-score-requests.js";
import { claimedScore, settledScore } from "./sqlite-reflection-scores.js";
import { anomalyWhere, bucketWhere } from "./sqlite-reflection-queries.js";
import { anomalyOfRow, bucketOfRow } from "./sqlite-reflection-rows.js";
import { addDelta, isFirstCount, writeDelta } from "./sqlite-reflection-writes.js";
import type {
  ReflectionAnomalyFilter,
  ReflectionAnomalySample,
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
} from "../reflection-rollup.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";

/** What a sweep empties, in this order. */
const EXPIRING_TABLES = [
  "agboss_reflection_rollups",
  "agboss_reflection_anomalies",
  "agboss_reflection_counted_runs",
  "agboss_reflection_scores",
  "agboss_reflection_score_requests",
] as const;

/**
 * What `SqliteReflectionRollupRepository` does on its file (#1664), loaded with the first delta or read, never with the root entry. Every
 * method is one synchronous group of statements the repository serves; each write is one `BEGIN IMMEDIATE` transaction.
 */
export class SqliteReflectionStore {
  constructor(private readonly connection: Pick<SqliteConnection, "database" | "transaction">) {}

  recordRunDelta(delta: ReflectionRollupDelta, anomaly?: ReflectionAnomalySample): void {
    assertReflectionWrite(delta, anomaly);
    this.connection.transaction(() => {
      this.#refuseErased(delta, anomaly);
      const { database } = this.connection;
      if (isFirstCount(database, delta)) writeDelta(database, delta, anomaly);
    });
  }

  recordFeedbackDelta(delta: ReflectionFeedbackDelta, anomaly?: ReflectionAnomalySample): void {
    assertReflectionWrite(delta, anomaly);
    this.connection.transaction(() => {
      this.#refuseErased(delta, anomaly);
      writeDelta(this.connection.database, feedbackAsBucketDelta(delta), anomaly);
    });
  }

  queryBuckets(filter: ReflectionQueryFilter): readonly ReflectionRollupBucket[] {
    const where = bucketWhere(filter);
    return this.connection.database
      .prepare(
        `SELECT * FROM agboss_reflection_rollups WHERE ${where.sql}
         ORDER BY bucket_start_ms, tenant_id, bucket_width_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow`,
      )
      .all(...where.values)
      .map(bucketOfRow);
  }

  listAnomalies(filter: ReflectionAnomalyFilter): readonly ReflectionAnomalySample[] {
    const where = anomalyWhere(filter);
    assertReflectionLimit(filter.limit);
    return this.connection.database
      .prepare(
        `SELECT * FROM agboss_reflection_anomalies WHERE ${where.sql}
         ORDER BY recorded_at DESC, anomaly_id DESC LIMIT ?`,
      )
      .all(...where.values, filter.limit)
      .map(anomalyOfRow);
  }

  findAnomalyByExecutionId(
    tenantId: string,
    executionId: string,
  ): ReflectionAnomalySample | undefined {
    const row = this.connection.database
      .prepare(
        `SELECT * FROM agboss_reflection_anomalies WHERE tenant_id = ? AND execution_id = ?
         ORDER BY recorded_at DESC, anomaly_id DESC LIMIT 1`,
      )
      .get(tenantId, executionId);
    return row === undefined ? undefined : anomalyOfRow(row);
  }

  claimScore(claim: ReflectionScoreClaim): ReflectionScoreClaimed {
    assertReflectionScoreClaim(claim);
    return this.connection.transaction(() => claimedScore(this.connection.database, claim));
  }

  settleScore(settlement: ReflectionScoreSettlement): boolean {
    assertReflectionScoreSettlement(settlement);
    return this.connection.transaction(() => {
      const isSettled = settledScore(this.connection.database, settlement);
      if (isSettled && settlement.delta !== undefined)
        addDelta(this.connection.database, settlement.delta);
      return isSettled;
    });
  }

  claimScoreRequest(claim: ReflectionScoreRequestClaim): ReflectionScoreRequestClaimed {
    assertReflectionScoreRequestClaim(claim);
    return this.connection.transaction(() => claimedRequest(this.connection.database, claim));
  }

  updateScoreRequest(update: ReflectionScoreRequestUpdate): boolean {
    assertReflectionScoreRequestUpdate(update);
    return this.connection.transaction(() => updatedRequest(this.connection.database, update));
  }

  deleteExpiredBefore(now: Date, limit: number): number {
    assertReflectionLimit(limit);
    return this.connection.transaction(() =>
      EXPIRING_TABLES.reduce(
        (deleted, table) => deleted + this.#deleteExpired(table, now.getTime(), limit - deleted),
        0,
      ),
    );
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

  /** The tree's terminal fence or its collection (#1689), then the unfinished erasures: a late writer writes nothing behind either (#1664). */
  #refuseErased(tree: WrittenTree, anomaly: ReflectionAnomalySample | undefined): void {
    refusedIfGone(this.connection.database, tree, "recordReflection");
    refusedIfBlocked(this.connection.database, tree, anomaly);
  }
}
