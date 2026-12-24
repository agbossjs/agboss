import type { DatabaseSync } from "node:sqlite";
import { COLLECTED, livingMarks } from "../fence-mark.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import type { LeaseKey } from "./sqlite-erasure-trees.js";

/**
 * The tree's fence row is being collected (#1689 re-review), said on its root's id row before the stores are asked: from
 * then on a payload write of the tree is refused (`refusedIfGone`), so nothing lands between the stores' "holds nothing"
 * and the removal. The mark answered is the sweep's own (#1689 security review; `markAfter` of `fence-mark.ts`, in SQL): a sweep that overlaps another overwrites it, so the
 * first neither removes the row nor lifts the mark the second set. A crashed sweep's mark is taken over by the next.
 */
export function markFenceCollected(database: DatabaseSync, tree: LeaseKey, now: number): number {
  const row = database
    .prepare(
      `UPDATE execution_ids SET fence_collected = MAX(?, ABS(COALESCE(fence_collected, 0)) + 1)
       WHERE execution_id = ? AND tenant_id = ? RETURNING fence_collected`,
    )
    .get(now, tree.rootExecutionId, tree.tenantId);
  // a root that was never claimed has no row to mark: no mark is its own, so its fence row stays
  return Number(row?.fence_collected ?? -1);
}

/** The fence row went: the tree is collected for good, by no sweep's mark (`COLLECTED`). */
export function settleFenceCollected(database: DatabaseSync, tree: LeaseKey): void {
  database
    .prepare(
      "UPDATE execution_ids SET fence_collected = ? WHERE execution_id = ? AND tenant_id = ?",
    )
    .run(COLLECTED, tree.rootExecutionId, tree.tenantId);
}

/** Whether the tree is still marked by this sweep's `mark`: no other sweep took the collection over or called it off. */
export const isMarkedBy = (database: DatabaseSync, tree: LeaseKey, mark: number): boolean =>
  database
    .prepare(
      "SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ? AND fence_collected = ?",
    )
    .get(tree.rootExecutionId, tree.tenantId, mark) !== undefined;

/**
 * The collection called off (a store still holds the tree's data, or the row changed): its writes are taken again — only
 * while the mark is this sweep's own and the fence row is still there, so a tree another sweep collected stays collected.
 */
export function unmarkFenceCollected(database: DatabaseSync, tree: LeaseKey, mark: number): void {
  database
    .prepare(
      `UPDATE execution_ids SET fence_collected = -fence_collected WHERE execution_id = ? AND tenant_id = ? AND fence_collected = ?
       AND EXISTS (SELECT 1 FROM agboss_tree_fences f WHERE f.tenant_id = ? AND f.root_execution_id = ?)`,
    )
    .run(tree.rootExecutionId, tree.tenantId, mark, tree.tenantId, tree.rootExecutionId);
}

/**
 * The marks that sweeps left which died before they settled (`fence-mark.ts`), lifted: also on a row an open erasure blocks, or a
 * hold keeps, which no page reads. Only while the fence row is there — a collected tree stays collected. Read by an index of the
 * marks alone (`execution_ids_fence_marks`).
 */
export function liftedStaleMarks(connection: SqliteConnection, now: number): void {
  const living = livingMarks(now);
  connection.database
    .prepare(
      `UPDATE execution_ids SET fence_collected = -fence_collected
       WHERE fence_collected > 0 AND fence_collected NOT BETWEEN ? AND ?
       AND EXISTS (SELECT 1 FROM agboss_tree_fences f
         WHERE f.tenant_id = execution_ids.tenant_id AND f.root_execution_id = execution_ids.execution_id)`,
    )
    .run(living.from, living.to);
}
