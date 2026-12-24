import type { DatabaseSync } from "node:sqlite";
import { COLLECTED } from "../fence-mark.js";
import { erasedWriteOf, type WrittenTree } from "../erasure-write.js";

/** Refuses `writer`'s write when the tree's fence row says it was erased; call it first in the write's transaction. */
export function refusedIfErased(database: DatabaseSync, tree: WrittenTree, writer: string): void {
  const found = database
    .prepare(
      `SELECT 1 AS found FROM agboss_tree_fences
       WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NOT NULL`,
    )
    .get(tree.tenantId, tree.rootExecutionId);
  if (found !== undefined) throw erasedWriteOf(tree, writer);
}

/**
 * Refuses `writer`'s payload write when the tree was erased — or (#1689 re-review) is being or was collected: its id row
 * says so before the stores are asked whether they hold its data, so a late write never lands unseen behind that answer.
 * Call it first in the write's transaction.
 */
export function refusedIfGone(database: DatabaseSync, tree: WrittenTree, writer: string): void {
  refusedIfErased(database, tree, writer);
  const collecting = database
    .prepare(
      `SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ?
       AND fence_collected >= ${String(COLLECTED)}`,
    )
    .get(tree.rootExecutionId, tree.tenantId);
  if (collecting !== undefined) throw erasedWriteOf(tree, writer);
}
