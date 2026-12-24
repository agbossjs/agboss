import type { DatabaseSync } from "node:sqlite";
import { CLOSED_UNUSED, type ClaimedExecution } from "../tree-gone.js";

/**
 * A claimed id no execution ran under is closed (#1689, `closeUnusedExecutionId`), in the caller's transaction: its last
 * token says so (`CLOSED_UNUSED`), so it is never taken, and its fence row counts as ended at `now`. A key with a lease row, or whose lease the sweep
 * removed, stays as it is.
 */
export function closedUnused(
  database: DatabaseSync,
  { tenantId, executionId }: ClaimedExecution,
  now: number,
): void {
  const { changes } = database
    .prepare(
      `UPDATE execution_ids SET ended_token = ?
       WHERE execution_id = ? AND tenant_id = ? AND ended_token IS NULL AND NOT EXISTS (
         SELECT 1 FROM execution_leases l
         WHERE l.tenant_id = execution_ids.tenant_id AND l.root_execution_id = execution_ids.execution_id)`,
    )
    .run(CLOSED_UNUSED, executionId, tenantId);
  if (Number(changes) === 0) return;
  database
    .prepare(
      "UPDATE agboss_tree_fences SET lease_ended_at = ? WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .run(now, tenantId, executionId);
}
