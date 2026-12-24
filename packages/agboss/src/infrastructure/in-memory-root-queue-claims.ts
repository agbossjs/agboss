import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { claimableIn } from "./in-memory-root-queue-ops.js";
import { givenBackIn, prunedLevels } from "./in-memory-queue-levels.js";
import { fairlyClaimed } from "./in-memory-tenant-queue.js";
import type { RootClaimCodecs, RootClaimEligibility } from "./root-claim.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";
import { claimedRoot, endedRoot, isKeyExpired, rootClaimOrder } from "./root-queue-results.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";

/** What the in-memory root queue does to its rows from a claim to the retention: each a synchronous step, so each is atomic. */

/** Who claims, what it may start and read, how the tenants share and when. */
export interface InMemoryRootClaim {
  readonly instanceId: string;
  readonly eligibility: RootClaimEligibility | undefined;
  readonly codecs: RootClaimCodecs | undefined;
  readonly fairness: QueueClaimFairness | undefined;
  readonly now: Date;
}

/** `RootExecutionQueueRepository.claimNextQueued`. */
export function claimedRootIn(
  database: InMemoryDatabase,
  claim: InMemoryRootClaim,
): QueuedRootExecution | undefined {
  const { instanceId, eligibility, codecs, fairness, now } = claim;
  const queued = claimableIn(database, eligibility, codecs).sort(rootClaimOrder);
  const first = fairlyClaimed(database, queued, {
    fairness,
    now,
    queue: "root",
    rows: database.rootQueue.values(),
  });
  if (first === undefined) return undefined;
  const claimed = claimedRoot(first, instanceId, now);
  database.rootQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
  return claimed;
}

/** Whether the root is still the claim made at `claimedAt`. */
export const isClaimOf =
  (claimedAt: Date) =>
  (root: QueuedRootExecution): boolean =>
    root.claimedAt?.getTime() === claimedAt.getTime();

/** `RootExecutionQueueRepository.requeueIfClaimed`: the tenant gets back what it was charged (#1616). */
export function requeuedIn(database: InMemoryDatabase, key: string, claimedAt: Date): boolean {
  const stored = database.rootQueue.get(key);
  if (stored?.status !== ExecutionRecordStatus.Running || !isClaimOf(claimedAt)(stored))
    return false;
  givenBackIn(database, "root", stored);
  database.rootQueue.set(key, {
    ...stored,
    status: ExecutionRecordStatus.Queued,
    instanceId: undefined,
    claimedAt: undefined,
    isWaiting: undefined,
    fairCharge: undefined,
  });
  for (const wake of database.rootQueueWatchers) wake();
  return true;
}

/** Ends the running root of `key` that is the caller's by `isOwn`; whether there was one. */
export function endedIn(
  database: InMemoryDatabase,
  key: string,
  end: { readonly status: ExecutionRecordStatus; readonly at: Date },
  isOwn: (root: QueuedRootExecution) => boolean,
): boolean {
  const stored = database.rootQueue.get(key);
  if (stored?.status !== ExecutionRecordStatus.Running || !isOwn(stored)) return false;
  database.rootQueue.set(key, endedRoot(stored, end.status, end.at));
  return true;
}

/** `RootExecutionQueueRepository.deleteExpiredBefore`. */
export function expiredDeletedIn(database: InMemoryDatabase, cutoff: Date): number {
  let count = 0;
  for (const [key, root] of [...database.rootQueue]) {
    const isEnded = root.endedAt !== undefined && root.endedAt.getTime() < cutoff.getTime();
    const isKept = root.idempotencyKeyDigest !== undefined && !isKeyExpired(root, cutoff);
    if (!isEnded || isKept) continue;
    database.rootQueue.delete(key);
    count += 1;
  }
  prunedLevels(database, cutoff);
  return count;
}
