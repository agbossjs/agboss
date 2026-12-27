import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";

/** The mark of a run that waits for its remote children (#1616), and the tenants with live work: what the SQLite queues keep and count beside the fair claim. */

const { Paused, Queued, Running } = ExecutionRecordStatus;

/**
 * Marks the claimed (or resumed) row of `table` as waiting for its remote children, or at work again; whether it did. Not for a holder
 * the row or its lease has moved on from: a mark under a later token stands, and a released lease's holder waits for nothing.
 */
export function markedWaiting(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  row: {
    readonly tenantId: string;
    readonly executionId: string;
    readonly isWaiting: boolean;
    readonly leaseToken: number;
  },
): boolean {
  const { changes } = database
    .prepare(
      `UPDATE ${table} AS q SET is_waiting = ?, waiting_token = ?
       WHERE tenant_id = ? AND execution_id = ? AND status IN (?, ?) AND COALESCE(waiting_token, 0) <= ?
         AND NOT EXISTS (SELECT 1 FROM execution_leases l
           WHERE l.tenant_id = q.tenant_id AND l.root_execution_id = q.execution_id
             AND (l.lease_epoch > ? OR (? AND l.released <> 0)))`,
    )
    .run(
      row.isWaiting ? 1 : null,
      row.leaseToken,
      row.tenantId,
      row.executionId,
      Running,
      Paused,
      row.leaseToken,
      row.leaseToken,
      row.isWaiting ? 1 : 0,
    );
  return Number(changes) === 1;
}

/** How many tenants have a live `Queued` or `Running` row in either queue. */
export const activeTenantCount = (database: DatabaseSync): number =>
  Number(
    // Stryker disable next-line OptionalChaining: equivalent: ungrouped SELECT COUNT(*) always returns one row
    database
      .prepare(
        `SELECT COUNT(*) AS n FROM (
       SELECT tenant_id FROM child_execution_queue WHERE status IN (?, ?)
       UNION SELECT tenant_id FROM root_execution_queue WHERE status IN (?, ?) AND is_shadow_dry_run IS NOT 1)`,
      )
      .get(Queued, Running, Queued, Running)?.n,
  );
