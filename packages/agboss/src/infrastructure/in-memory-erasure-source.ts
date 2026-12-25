import type { SourceTree } from "./execution-erasure.js";
import { claimedInMemoryWithKeys } from "./in-memory-erasure.js";
import { isStartBlockedInMemory } from "./in-memory-start-blocks.js";
import { isInMemoryCollecting } from "./in-memory-erasure-reach.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";

/**
 * Whether the tree a derived row is written for refuses it (#1665): its fence row says erased, is being or was collected (#1689:
 * the row would land unseen, its owner no longer known), or an unfinished erasure blocks its keys — the given ones or the ones
 * its fence row carries. Ask it in the same synchronous step as the write.
 */
export function isSourceErasedInMemory(database: InMemoryDatabase, source: SourceTree): boolean {
  const { tenantId, rootExecutionId } = source;
  const fence = database.treeFences.get(treeKeyOf(tenantId, rootExecutionId));
  return (
    fence?.erasedAt !== undefined ||
    isInMemoryCollecting(database, source) ||
    isStartBlockedInMemory(database, source) ||
    (fence !== undefined &&
      isStartBlockedInMemory(database, {
        tenantId,
        ownerId: fence.ownerId,
        threadId: fence.threadId,
      }))
  );
}

/**
 * A shadow bound to its source's tree (#1665): with the source's owner, its own tree on a fence row an erasure of that owner, the
 * thread or the tenant finds; `undefined` — nothing written — when an erasure covers the source. Any other root as it is.
 */
export function boundToSourceInMemory(
  database: InMemoryDatabase,
  root: QueuedRootExecution,
): QueuedRootExecution | undefined {
  const { sourceExecutionId, tenantId, threadId, executionId } = root;
  if (sourceExecutionId === undefined) return root;
  const source = { tenantId, threadId, ownerId: root.ownerId, rootExecutionId: sourceExecutionId };
  if (isSourceErasedInMemory(database, source)) return undefined;
  const fence = database.treeFences.get(treeKeyOf(tenantId, sourceExecutionId));
  const bound = { ...root, ownerId: root.ownerId ?? fence?.ownerId };
  claimedInMemoryWithKeys(database, { executionId, tenantId, threadId, ownerId: bound.ownerId });
  return bound;
}
