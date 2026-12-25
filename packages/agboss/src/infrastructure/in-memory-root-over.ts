import { ExecutionRecordStatus } from "./execution-record-status.js";
import { COLLECTED } from "./fence-mark.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { inMemoryTreeOfLease, markedInMemoryLeaseEnded } from "./in-memory-erasure-reach.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";
import { isKeyExpired, withoutKey, type KeptRoot } from "./root-queue-results.js";
import { ROW_SWEPT, type ClaimedExecution } from "./tree-gone.js";

/**
 * What a root's id and fence row learn when its row leaves the root queue for good (#1689, `sqlite-root-over.ts`): that the root is
 * over, and — it never had a lease — since when.
 */
export function notedInMemoryOver(
  database: InMemoryDatabase,
  { tenantId, executionId }: ClaimedExecution,
  now: number,
): void {
  const key = treeKeyOf(tenantId, executionId);
  if (database.treeEnds.get(key)?.endedToken !== undefined) return;
  const isNoted = markedInMemoryLeaseEnded(
    database,
    { tenantId, rootExecutionId: executionId },
    ROW_SWEPT,
  );
  const fence = database.treeFences.get(key);
  if (!isNoted || fence === undefined || database.executionLeases.has(key)) return;
  database.treeFences.set(key, { ...fence, leaseEndedAt: fence.leaseEndedAt ?? now });
}

/** Whether the root of this very id is over (#1689): its ended row or its lease was removed, or its tree is being or was collected. */
export function isRootOver(database: InMemoryDatabase, root: ClaimedExecution): boolean {
  const end = database.treeEnds.get(treeKeyOf(root.tenantId, root.executionId));
  if (end === undefined) return false;
  return end.endedToken !== undefined || (end.collectedBy ?? -1) >= COLLECTED;
}

const leaseOf = ({ tenantId, executionId }: QueuedRootExecution) => ({
  tenantId,
  rootExecutionId: executionId,
});

/** Whether the row is a paused root's whose id does not say yet that it is over: the run goes on once it is answered. */
const isResting = (database: InMemoryDatabase, root: QueuedRootExecution): boolean =>
  root.status === ExecutionRecordStatus.Paused &&
  root.erased !== true &&
  inMemoryTreeOfLease(database, leaseOf(root)) !== undefined &&
  !isRootOver(database, root);

/** The rows of the roots that ended before `cutoff`, removed but for `kept` and a business key that still holds; how many went. */
export function sweptIn(
  database: InMemoryDatabase,
  { cutoff, now }: { readonly cutoff: Date; readonly now: Date },
  kept: readonly KeptRoot[],
): number {
  const named = new Set(kept.map((root) => treeKeyOf(root.tenantId, root.executionId)));
  let count = 0;
  for (const [key, root] of [...database.rootQueue]) {
    const isDue = root.endedAt !== undefined && root.endedAt.getTime() < cutoff.getTime();
    const isKept = root.idempotencyKeyDigest !== undefined && !isKeyExpired(root, cutoff);
    if (!isDue || isKept || named.has(key)) continue;
    if (isResting(database, root)) {
      // nothing reads its payload once the root was claimed: it goes when the retention says so
      database.rootQueue.set(key, { ...withoutKey(root), payload: null, payloadCodec: undefined });
      continue;
    }
    // the id learns with the row's removal that its root is over (#1689), so a late save never finds neither
    notedInMemoryOver(database, root, now.getTime());
    database.rootQueue.delete(key);
    count += 1;
  }
  return count;
}
