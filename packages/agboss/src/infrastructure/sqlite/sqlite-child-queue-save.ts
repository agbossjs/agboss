import type { DatabaseSync } from "node:sqlite";
import type { QueuedChildExecution, WithdrawalLease } from "../child-execution-queue.repository.js";
import { refusedUnlessHeld } from "../child-withdrawal.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { givenBack } from "./sqlite-tenant-queue-state.js";

/** What a queued child's row keeps of the build that queued it (#1465): `build_id`, `snapshot_hash`, `build_sequence`, `entry_key`; then the tenant's weight (#1616). */
const buildOf = (child: QueuedChildExecution): (string | number | null)[] => [
  child.buildId ?? null,
  child.snapshotHash ?? null,
  child.buildSequence ?? null,
  child.entryKey ?? null,
  child.tenantWeight ?? null,
];

/** Inserts the child `Queued`, unless its id has a row; whether it did. */
function insertedChild(database: DatabaseSync, child: QueuedChildExecution): boolean {
  const inserted = database
    .prepare(
      `INSERT OR IGNORE INTO child_execution_queue
       (tenant_id, execution_id, root_execution_id, parent_execution_id, root_workflow, workflow,
        depth, status, run, queued_at, placement, exclude_instance_id,
        build_id, snapshot_hash, build_sequence, entry_key, tenant_weight)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      child.tenantId,
      child.executionId,
      child.rootExecutionId,
      child.parentExecutionId,
      child.rootWorkflow,
      child.workflow,
      child.depth,
      ExecutionRecordStatus.Queued,
      child.run,
      child.queuedAt.getTime(),
      child.placement ?? null,
      child.excludeInstanceId ?? null,
      ...buildOf(child),
    );
  return Number(inserted.changes) === 1;
}

/**
 * Saves a `Queued` child unless its id is queued (`INSERT OR IGNORE`); a `Paused` child, or a `Running` one whose claim is the
 * one the row carries (its claimer lost the lease), is queued again with this row's run, placement and build. `true` when this
 * call saved it. Call it in a transaction.
 */
export function savedChildOf(database: DatabaseSync, child: QueuedChildExecution): boolean {
  if (insertedChild(database, child)) return true;
  if (child.claimedAt !== undefined)
    givenBack(
      database,
      { queue: "child", depth: child.depth },
      {
        tenantId: child.tenantId,
        executionId: child.executionId,
        claimedAt: child.claimedAt.getTime(),
      },
    );
  const updated = database
    .prepare(
      `UPDATE child_execution_queue
       SET status = ?, run = ?, queued_at = ?, instance_id = NULL, claimed_at = NULL,
           ended_at = NULL, failure = NULL, placement = ?, exclude_instance_id = ?,
           build_id = ?, snapshot_hash = ?, build_sequence = ?, entry_key = ?, tenant_weight = ?,
           is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ?
         AND (status = ? OR (status = ? AND claimed_at = ?))`,
    )
    .run(
      ExecutionRecordStatus.Queued,
      child.run,
      child.queuedAt.getTime(),
      child.placement ?? null,
      child.excludeInstanceId ?? null,
      ...buildOf(child),
      child.tenantId,
      child.executionId,
      ExecutionRecordStatus.Paused,
      ExecutionRecordStatus.Running,
      child.claimedAt === undefined ? -1 : child.claimedAt.getTime(),
    );
  return Number(updated.changes) === 1;
}

/** Whether the parent's lease is held at its token now, and the token its row has. */
const LEASE_HELD = `SELECT lease_epoch AS epoch, released = 0 AND lease_epoch = ? AND expires_at > ? AS held
  FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?`;

/**
 * The queued child's row removed; whether it was. The parent's lease first, when it is given (#1897): lost, the withdrawal is refused.
 * Call it in a transaction: of the lease's next take and the withdrawal the file lets one be first.
 */
export function withdrawnChild(
  database: DatabaseSync,
  { tenantId, executionId }: Pick<QueuedChildExecution, "tenantId" | "executionId">,
  lease: WithdrawalLease | undefined,
  now: number,
): boolean {
  if (lease !== undefined) {
    const { leaseExecutionId, token } = lease;
    const row = database.prepare(LEASE_HELD).get(token, now, tenantId, leaseExecutionId);
    refusedUnlessHeld(tenantId, lease, row?.held === 1, row && Number(row.epoch));
  }
  const { changes } = database
    .prepare(
      "DELETE FROM child_execution_queue WHERE tenant_id = ? AND execution_id = ? AND status = ?",
    )
    .run(tenantId, executionId, ExecutionRecordStatus.Queued);
  return Number(changes) === 1;
}
