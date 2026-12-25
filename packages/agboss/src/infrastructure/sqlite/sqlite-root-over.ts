import type { DatabaseSync } from "node:sqlite";
import { ROW_SWEPT } from "../tree-gone.js";

/**
 * What a root's id and fence row learn when its row leaves `root_execution_queue` for good (#1689), in the caller's transaction and
 * before the row goes: the root is over, so no late save queues it again (`ROW_SWEPT`, where the id has no last token yet) — and,
 * for a root that never had a lease, as one withdrawn before a worker took it, since when, so that its fence row is collected: no
 * sweep of the leases ever stamps it. `rows`: the condition on `root_execution_queue` that names the rows, with its values.
 */
export function notedOver(
  database: DatabaseSync,
  rows: { readonly sql: string; readonly values: readonly (string | number)[] },
  now: number,
): void {
  database
    .prepare(
      `UPDATE execution_ids SET ended_token = ? WHERE ended_token IS NULL
         AND (tenant_id, execution_id) IN
             (SELECT tenant_id, execution_id FROM root_execution_queue WHERE ${rows.sql})`,
    )
    .run(ROW_SWEPT, ...rows.values);
  database
    .prepare(
      `UPDATE agboss_tree_fences SET lease_ended_at = ? WHERE lease_ended_at IS NULL
         AND (tenant_id, root_execution_id) IN
             (SELECT tenant_id, execution_id FROM root_execution_queue WHERE ${rows.sql})
         AND EXISTS (SELECT 1 FROM execution_ids i WHERE i.tenant_id = agboss_tree_fences.tenant_id
           AND i.execution_id = agboss_tree_fences.root_execution_id AND i.ended_token = ?)
         AND NOT EXISTS (SELECT 1 FROM execution_leases l WHERE l.tenant_id = agboss_tree_fences.tenant_id
           AND l.root_execution_id = agboss_tree_fences.root_execution_id)`,
    )
    .run(now, ...rows.values, ROW_SWEPT);
}
