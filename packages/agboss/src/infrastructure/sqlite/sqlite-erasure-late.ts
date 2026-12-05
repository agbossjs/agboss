import type { DatabaseSync } from "node:sqlite";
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
