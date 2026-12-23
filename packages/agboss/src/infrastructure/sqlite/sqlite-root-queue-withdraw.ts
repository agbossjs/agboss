import type { DatabaseSync } from "node:sqlite";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { rootOf } from "./sqlite-root-queue-rows.js";
import { prunedStates } from "./sqlite-tenant-queue-state.js";

/** Withdrawing queued roots from `root_execution_queue` (#1614): each in one transaction with the read of the row, so a claim and a withdrawal of one row never both win. */

/** A queued row removed — or, with a business key, kept `Cancelled` with no payload. */
function withdrawn(connection: SqliteConnection, root: QueuedRootExecution, at: number): void {
  const { database } = connection;
  if (root.idempotencyKeyDigest === undefined) {
    database
      .prepare("DELETE FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ?")
      .run(root.tenantId, root.executionId);
    return;
  }
  database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, payload = NULL, ended_at = ?
       WHERE tenant_id = ? AND execution_id = ?`,
    )
    .run(ExecutionRecordStatus.Cancelled, at, root.tenantId, root.executionId);
}

/** The queued roots of a thread, withdrawn; the rows as they were. */
export const withdrawnOfThread = (
  connection: SqliteConnection,
  at: number,
  thread: { readonly tenantId: string; readonly threadId: string },
): readonly QueuedRootExecution[] =>
  connection.transaction(() => {
    const rows = connection.database
      .prepare(
        "SELECT * FROM root_execution_queue WHERE tenant_id = ? AND thread_id = ? AND status = ?",
      )
      .all(thread.tenantId, thread.threadId, ExecutionRecordStatus.Queued)
      .map(rootOf);
    for (const row of rows) withdrawn(connection, row, at);
    return rows;
  });

/** One queued root, withdrawn; `true` when this call did. */
export const withdrawnRoot = (
  connection: SqliteConnection,
  at: number,
  root: { readonly tenantId: string; readonly executionId: string },
): boolean =>
  connection.transaction(() => {
    const row = connection.database
      .prepare(
        "SELECT * FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ? AND status = ?",
      )
      .get(root.tenantId, root.executionId, ExecutionRecordStatus.Queued);
    if (row === undefined) return false;
    withdrawn(connection, rootOf(row), at);
    return true;
  });

/**
 * The ended roots that ended before `cutoff` and whose business key ran out by then, deleted; how many. The tenants' virtual times that
 * say nothing more go with them, uncounted (#1616). Call it in a transaction.
 */
export function expiredRootsDeleted(database: DatabaseSync, cutoff: number): number {
  const { changes } = database
    .prepare(
      `DELETE FROM root_execution_queue WHERE ended_at IS NOT NULL AND ended_at < ?
         AND (idempotency_key_digest IS NULL
              OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= ?))`,
    )
    .run(cutoff, cutoff);
  prunedStates(database, cutoff);
  return Number(changes);
}
