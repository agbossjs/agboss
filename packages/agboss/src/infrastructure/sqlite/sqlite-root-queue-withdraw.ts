import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { rootOf } from "./sqlite-root-queue-rows.js";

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

/** The roots of a thread that are not over (`Queued`, `Running`), in one statement. */
export const openOfThread = (
  connection: SqliteConnection,
  thread: { readonly tenantId: string; readonly threadId: string },
): readonly QueuedRootExecution[] =>
  connection.database
    .prepare(
      "SELECT * FROM root_execution_queue WHERE tenant_id = ? AND thread_id = ? AND status IN (?, ?)",
    )
    .all(
      thread.tenantId,
      thread.threadId,
      ExecutionRecordStatus.Queued,
      ExecutionRecordStatus.Running,
    )
    .map(rootOf);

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
