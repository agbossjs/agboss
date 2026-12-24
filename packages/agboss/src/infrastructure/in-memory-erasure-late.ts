import { COLLECTED } from "./fence-mark.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { treeKeyOf } from "./in-memory-database.js";
import { erasedWriteOf, type WrittenTree } from "./erasure-write.js";

/** Refuses `writer`'s write when the tree's fence row says it was erased; call it first in the write's one step. */
export function refusedIfErasedInMemory(
  database: InMemoryDatabase,
  tree: WrittenTree,
  writer: string,
): void {
  if (
    database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.erasedAt !== undefined
  )
    throw erasedWriteOf(tree, writer);
}

/**
 * Refuses `writer`'s payload write when the tree was erased — or (#1689 re-review) is being or was collected: the mark is
 * set before the stores are asked whether they hold its data, so a late write never lands unseen behind that answer.
 */
export function refusedIfGoneInMemory(
  database: InMemoryDatabase,
  tree: WrittenTree,
  writer: string,
): void {
  refusedIfErasedInMemory(database, tree, writer);
  if (
    (database.treeEnds.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.collectedBy ?? -1) >=
    COLLECTED
  )
    throw erasedWriteOf(tree, writer);
}

/** The same refusal as a store of the instance's memory takes it: asked first in each write. */
export const refusingGoneInMemory =
  (database: InMemoryDatabase) =>
  (tree: WrittenTree, writer: string): void => {
    refusedIfGoneInMemory(database, tree, writer);
  };
