import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RootExecutionQueueCounts, RunningRootPage } from "../root-queue-results.js";
import { CountRow, dateOf, rootOf } from "./sqlite-root-queue-rows.js";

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

/** One aggregate over the claims index's `status` prefix: the queued and the running rows only. */
export function countsOf(database: DatabaseSync): RootExecutionQueueCounts {
  const { Queued, Running } = ExecutionRecordStatus;
  const row = database
    .prepare(
      `SELECT COALESCE(SUM(status = ?), 0) AS queued, COALESCE(SUM(status = ?), 0) AS running,
              MIN(CASE WHEN status = ? THEN queued_at END) AS oldest
       FROM root_execution_queue WHERE status IN (?, ?)`,
    )
    .get(Queued, Running, Queued, Queued, Running);
  const { queued, running, oldest } = CountRow.parse(row);
  return { queued, running, oldestQueuedAt: dateOf(oldest) };
}
