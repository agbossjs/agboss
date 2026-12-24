import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RootExecutionQueueCounts, RunningRootPage } from "../root-queue-results.js";
import { z } from "zod";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import type { RootClaimCodecs } from "../root-claim.js";
import {
  CountRow,
  dateOf,
  rootOf,
  unreadOnlySql,
  unreadRootSql,
} from "./sqlite-root-queue-rows.js";

/** What the SQLite root queue reads of its rows without changing them (#1614). */

/** The `Running` roots, a page at a time in key order (the tenant and the execution id). */
export function runningPageOf(
  database: DatabaseSync,
  limit: number,
  after?: string,
): RunningRootPage {
  const rows = database
    .prepare(
      `SELECT * FROM root_execution_queue WHERE status = ? AND (tenant_id || char(0) || execution_id) > ?
       ORDER BY tenant_id, execution_id LIMIT ?`,
    )
    .all(ExecutionRecordStatus.Running, after ?? "", limit + 1)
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

/** One aggregate over the claims index's `status` prefix: the queued and the running rows only, a queued shadow (#1665) left out. */
export function countsOf(database: DatabaseSync): RootExecutionQueueCounts {
  const { Queued, Running } = ExecutionRecordStatus;
  const row = database
    .prepare(
      `SELECT COALESCE(SUM(status = ? AND COALESCE(is_shadow_dry_run, 0) = 0), 0) AS queued, COALESCE(SUM(status = ?), 0) AS running,
              MIN(CASE WHEN status = ? AND COALESCE(is_shadow_dry_run, 0) = 0 THEN queued_at END) AS oldest
       FROM root_execution_queue WHERE status IN (?, ?)`,
    )
    .get(Queued, Running, Queued, Queued, Running);
  const { queued, running, oldest } = CountRow.parse(row);
  return { queued, running, oldestQueuedAt: dateOf(oldest) };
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
