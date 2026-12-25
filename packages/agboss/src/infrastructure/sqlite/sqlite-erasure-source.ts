import type { DatabaseSync } from "node:sqlite";
import type { SourceTree } from "../execution-erasure.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import { claimedWithKeys, fenceOf, isStartBlocked } from "./sqlite-erasure-claim.js";
import { isCollecting } from "./sqlite-erasure-trees.js";

/**
 * Whether the tree a derived row is written for refuses it (#1665): its fence row says erased, is being or was collected (#1689:
 * the row would land unseen, its owner no longer known), or an unfinished erasure blocks its keys — the given ones or the ones
 * its fence row carries. Call it in the write's own `BEGIN IMMEDIATE`.
 */
export function isSourceErased(database: DatabaseSync, source: SourceTree): boolean {
  const { tenantId, rootExecutionId } = source;
  const fence = fenceOf(database, tenantId, rootExecutionId);
  return (
    fence?.is_erased === 1 ||
    isCollecting(database, source) ||
    isStartBlocked(database, source) ||
    isStartBlocked(database, {
      tenantId,
      ownerId: fence?.owner_id ?? undefined,
      threadId: fence?.thread_id ?? undefined,
    })
  );
}

/**
 * A shadow bound to its source's tree (#1665): with the source's owner, its own tree on a fence row an erasure of that owner, the
 * thread or the tenant finds; `undefined` — nothing written — when an erasure covers the source. Any other root as it is.
 */
export function boundToSource(
  database: DatabaseSync,
  root: QueuedRootExecution,
): QueuedRootExecution | undefined {
  const { sourceExecutionId, tenantId, threadId, executionId } = root;
  if (sourceExecutionId === undefined) return root;
  const source = { tenantId, threadId, ownerId: root.ownerId, rootExecutionId: sourceExecutionId };
  if (isSourceErased(database, source)) return undefined;
  const ownerId = root.ownerId ?? fenceOf(database, tenantId, sourceExecutionId)?.owner_id;
  const bound = { ...root, ownerId: ownerId ?? undefined };
  claimedWithKeys(database, { executionId, tenantId, threadId, ownerId: bound.ownerId });
  return bound;
}
