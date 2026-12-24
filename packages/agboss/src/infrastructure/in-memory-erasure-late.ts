import { ErasureInProgressError } from "../core/erasure-errors.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { treeKeyOf } from "./in-memory-database.js";
import { isStartBlockedInMemory } from "./in-memory-erasure.js";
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
 * Refuses a late write for a tree (`ErasureInProgressError`) while an unfinished erasure blocks the keys the write names or those
 * its tree was started for: an erasure that already passed the rows must not be written behind. Call it in the write's one step.
 */
export function refusedIfBlockedInMemory(
  database: InMemoryDatabase,
  tree: WrittenTree,
  person?: { readonly ownerId?: string | undefined; readonly threadId?: string | undefined },
): void {
  const { tenantId } = tree;
  const fence = database.treeFences.get(treeKeyOf(tenantId, tree.rootExecutionId));
  if (
    isStartBlockedInMemory(database, {
      tenantId,
      ownerId: person?.ownerId,
      threadId: person?.threadId,
    }) ||
    isStartBlockedInMemory(database, {
      tenantId,
      ownerId: fence?.ownerId,
      threadId: fence?.threadId,
    })
  )
    throw new ErasureInProgressError();
}
