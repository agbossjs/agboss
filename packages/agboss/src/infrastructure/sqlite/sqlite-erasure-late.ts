import type { DatabaseSync } from "node:sqlite";
import { erasedWriteOf, type WrittenTree } from "../erasure-write.js";

/**
 * Refuses `writer`'s write when the tree's fence row says it was erased; call it first in the write's transaction. The read
 * locks nothing itself: `BEGIN IMMEDIATE` holds the file's one write lock, so no `markErased` runs beside it. A database with
 * row locks seeds the row and locks it by its key first (`ExecutionRecordRepository.createThread`).
 */
export function refusedIfErased(database: DatabaseSync, tree: WrittenTree, writer: string): void {
  const found = database
    .prepare(
      "SELECT erased_at FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId);
  if (found !== undefined && found.erased_at !== null) throw erasedWriteOf(tree, writer);
}
