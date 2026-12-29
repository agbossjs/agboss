import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RootExecutionQueueCounts, RunningRootPage } from "../root-queue-results.js";
import { z } from "zod";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import type { RootClaimCodecs } from "../root-claim.js";
import { CountRow, dateOf, rootOf } from "./sqlite-root-queue-rows.js";
import { unreadOnlySql, unreadRootSql } from "./sqlite-root-queue-skips.js";

/** What the SQLite root queue reads of its rows without changing them (#1614). */

/** A root parked by `app.pause` before it began (#1890): one that rests at a pause has `ended_at`. */
export const PARKED = `status = 'paused' AND ended_at IS NULL`;

/** The `Running` roots, a page at a time in key order. */
export const runningPageOf = (
  database: DatabaseSync,
  limit: number,
  after?: string,
): RunningRootPage => rootPageOf(database, "status = 'running'", limit, after);

/** The roots `isIn` (a condition of this file's own) picks, a page at a time in key order (the tenant and the execution id). */
export function rootPageOf(
  database: DatabaseSync,
  isIn: string,
  limit: number,
  after?: string,
): RunningRootPage {
  const rows = database
    .prepare(
      `SELECT * FROM root_execution_queue WHERE ${isIn} AND (tenant_id || char(0) || execution_id) > ?
       ORDER BY tenant_id, execution_id LIMIT ?`,
    )
    .all(after ?? "", limit + 1)
    .map(rootOf);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: `${last.tenantId}\u0000${last.executionId}` }
      : {}),
  };
}

/** One aggregate over the claims index's `status` prefix: the queued, the running and the paused rows only, a queued shadow (#1665) left out. */
export function countsOf(database: DatabaseSync): RootExecutionQueueCounts {
  const { Paused, Queued, Running } = ExecutionRecordStatus;
  const row = database
    .prepare(
      `SELECT COALESCE(SUM(status = ? AND is_shadow_dry_run IS NOT 1), 0) AS queued,
              COALESCE(SUM(status = ? AND is_shadow_dry_run IS NOT 1), 0) AS running,
              COALESCE(SUM(${PARKED}), 0) AS parked,
              COALESCE(SUM(status = ? AND is_shadow_dry_run = 1), 0) AS shadows,
              MIN(CASE WHEN status = ? AND is_shadow_dry_run IS NOT 1 THEN queued_at END) AS oldest
       FROM root_execution_queue WHERE status IN (?, ?, ?)`,
    )
    .get(Queued, Running, Queued, Queued, Queued, Running, Paused);
  const { queued, running, parked, shadows, oldest } = CountRow.parse(row);
  return { queued, running, parked, oldestQueuedAt: dateOf(oldest), queuedShadows: shadows };
}

/** What a claim with `codecs` skips (#1689): how many `Queued` roots, and the oldest `limit` unread ones. */
export function codecBlockedOf(
  database: DatabaseSync,
  codecs: RootClaimCodecs,
  limit: number,
): { readonly count: number; readonly rows: readonly QueuedRootExecution[] } {
  const skipped = unreadRootSql(codecs, "q");
  const counted = database
    .prepare(
      `SELECT COUNT(*) AS n FROM root_execution_queue q WHERE status = ? AND erased = 0 AND ${skipped.sql}`,
    )
    .get(ExecutionRecordStatus.Queued, ...skipped.params);
  const unread = unreadOnlySql(codecs, "u");
  const rows = database
    .prepare(
      `SELECT * FROM root_execution_queue u WHERE status = ? AND erased = 0 AND ${unread.sql}
       ORDER BY queued_at, execution_id LIMIT ?`,
    )
    .all(ExecutionRecordStatus.Queued, ...unread.params, limit)
    .map(rootOf);
  return { count: z.object({ n: z.number() }).parse(counted).n, rows };
}

/** Finds one root row by `(tenantId, executionId)`. */
export function findRootRow(
  database: DatabaseSync,
  tenantId: string,
  executionId: string,
): QueuedRootExecution | undefined {
  const row = database
    .prepare("SELECT * FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ?")
    .get(tenantId, executionId);
  return row === undefined ? undefined : rootOf(row);
}
