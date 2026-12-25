import type { DatabaseSync } from "node:sqlite";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
} from "../root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { isKeptWithdrawn, type KeptRoot } from "../root-queue-results.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { notedOver } from "./sqlite-root-over.js";
import { PARKED } from "./sqlite-root-queue-reads.js";
import { rootOf } from "./sqlite-root-queue-rows.js";
import { sweptRoots } from "./sqlite-root-queue-save.js";
import { prunedStates } from "./sqlite-tenant-queue-state.js";

/** Withdrawing queued roots from `root_execution_queue` (#1614): each in one transaction with the read of the row, so a claim and a withdrawal of one row never both win. */

/** A queued row removed, its id told that the root is over — or, with a business key or a schedule's slot, kept `Cancelled` with no payload. */
function withdrawn(connection: SqliteConnection, root: QueuedRootExecution, at: number): void {
  const { database } = connection;
  if (!isKeptWithdrawn(root)) {
    const row = {
      sql: "tenant_id = ? AND execution_id = ?",
      values: [root.tenantId, root.executionId],
    };
    notedOver(database, row, at);
    database.prepare(`DELETE FROM root_execution_queue WHERE ${row.sql}`).run(...row.values);
    return;
  }
  database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, payload = NULL, ended_at = ?
       WHERE tenant_id = ? AND execution_id = ?`,
    )
    .run(ExecutionRecordStatus.Cancelled, at, root.tenantId, root.executionId);
}

/** The rows `roots` names; `IS`, not `=`: a row of no owner is found by a call that names none. */
const whereOf = (roots: QueuedRootsOfThread) => ({
  sql: `tenant_id = ? AND thread_id = ? AND workflow = ?${roots.anyOwner === true ? "" : " AND owner_id IS ?"}`,
  values: [
    ...[roots.tenantId, roots.threadId, roots.workflow],
    ...(roots.anyOwner === true ? [] : [roots.ownerId ?? null]),
  ],
});

/** The roots of a thread that are not over (`Queued`, parked, `Running`), in one statement. */
export const openOfThread = (
  connection: SqliteConnection,
  roots: QueuedRootsOfThread,
): readonly QueuedRootExecution[] => {
  const { sql, values } = whereOf(roots);
  return connection.database
    .prepare(
      `SELECT * FROM root_execution_queue WHERE ${sql} AND (status IN (?, ?) OR (${PARKED}))`,
    )
    .all(...values, ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running)
    .map(rootOf);
};

/** One queued or parked root, withdrawn; `true` when this call did. */
export const withdrawnRoot = (
  connection: SqliteConnection,
  at: number,
  root: { readonly tenantId: string; readonly executionId: string },
): boolean =>
  connection.transaction(() => {
    const row = connection.database
      .prepare(
        `SELECT * FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ? AND (status = ? OR (${PARKED}))`,
      )
      .get(root.tenantId, root.executionId, ExecutionRecordStatus.Queued);
    if (row === undefined) return false;
    withdrawn(connection, rootOf(row), at);
    return true;
  });

/**
 * The ended roots that ended before `at` and whose business key ran out by then, but for `kept`, deleted; how many. The tenants'
 * virtual times that say nothing more go with them, uncounted (#1616). Call it in a transaction.
 */
export function expiredRootsDeleted(
  database: DatabaseSync,
  times: { readonly at: number; readonly now: number },
  kept: readonly KeptRoot[],
): number {
  const count = sweptRoots(database, times, kept);
  prunedStates(database, times.at);
  return count;
}

/** An experiment's queued roots, let go: its shadow dry runs deleted, the others free for any build. How many rows it changed. */
export const unpinnedOfExperiment = (
  connection: SqliteConnection,
  now: Date,
  experimentId: string,
): number =>
  connection.transaction(() => {
    const { database } = connection;
    const queued = [experimentId, ExecutionRecordStatus.Queued] as const;
    const dropped = {
      sql: `experiment_id = ? AND (status = ? OR (${PARKED})) AND is_shadow_dry_run = 1`,
      values: queued,
    };
    notedOver(database, dropped, now.getTime());
    const shadows = database
      .prepare(`DELETE FROM root_execution_queue WHERE ${dropped.sql}`)
      .run(...queued).changes;
    const pinned = database
      .prepare(
        `UPDATE root_execution_queue SET target_build_id = NULL WHERE experiment_id = ? AND (status = ? OR (${PARKED}))`,
      )
      .run(...queued).changes;
    return Number(shadows) + Number(pinned);
  });
