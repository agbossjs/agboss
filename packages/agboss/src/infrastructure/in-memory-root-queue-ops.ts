import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import {
  mayClaimRoot,
  skippedForCodecs,
  type RootClaimCodecs,
  type RootClaimEligibility,
} from "./root-claim.js";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
} from "./root-execution-queue.repository.js";
import {
  isKeptWithdrawn,
  isKeyExpired,
  isLate,
  sameFingerprint,
  sameKey,
  slotTakenBy,
  withoutKey,
  type EnqueueRootOutcome,
  type KeptRoot,
} from "./root-queue-results.js";

/** What the in-memory root queue does to its rows on enqueue and withdrawal (#1614): each a synchronous step, so each is atomic. */

/** Two texts as a store compares them: by their UTF-8 bytes, the order of the cursor and of the page alike. */
export const byBytes = (first: string, second: string): number =>
  Buffer.compare(Buffer.from(first), Buffer.from(second));

const isTreeErased = (database: InMemoryDatabase, root: QueuedRootExecution): boolean =>
  database.treeFences.get(treeKeyOf(root.tenantId, root.executionId))?.erasedAt !== undefined;

/** The outcome of a business key a stored row holds; a key that ran out is cleared on its row, and is none. */
function keyedIn(
  database: InMemoryDatabase,
  now: Date,
  root: QueuedRootExecution,
): EnqueueRootOutcome | undefined {
  for (const [key, stored] of database.rootQueue) {
    if (!sameKey(stored, root)) continue;
    if (isKeyExpired(stored, now)) {
      database.rootQueue.set(key, withoutKey(stored));
      continue;
    }
    // an erased root's row — tombstoned, or its tree's fence already erased — is refused, never replayed
    if (stored.erased === true || isTreeErased(database, stored)) return { kind: "erased" };
    return sameFingerprint(stored, root) ? { kind: "replayed", row: stored } : { kind: "conflict" };
  }
  return undefined;
}

/** The outcome of a schedule slot a stored row holds (#1615): at most one root per `scheduleSlotKey`, in any state. */
function slotTakenIn(
  database: InMemoryDatabase,
  root: QueuedRootExecution,
): EnqueueRootOutcome | undefined {
  if (root.scheduleSlotKey === undefined) return undefined;
  for (const stored of database.rootQueue.values()) {
    if (stored.scheduleSlotKey !== root.scheduleSlotKey) continue;
    return slotTakenBy(stored, stored.erased === true || isTreeErased(database, stored), root);
  }
  return undefined;
}

/** A root saved `Queued`, or the outcome that says why not: its tree erased, the root or its business key already there. */
export function enqueuedIn(
  database: InMemoryDatabase,
  now: Date,
  root: QueuedRootExecution,
): EnqueueRootOutcome {
  const { rootQueue } = database;
  if (isTreeErased(database, root)) return { kind: "erased" };
  const key = treeKeyOf(root.tenantId, root.executionId);
  const same = rootQueue.get(key);
  if (same !== undefined)
    return same.erased === true ? { kind: "erased" } : { kind: "replayed", row: same };
  const found = keyedIn(database, now, root);
  if (found !== undefined) return found;
  const taken = slotTakenIn(database, root);
  if (taken !== undefined) return taken;
  if (isLate(root, now)) return { kind: "late" };
  const row: QueuedRootExecution = {
    ...root,
    status: ExecutionRecordStatus.Queued,
    instanceId: undefined,
    claimedAt: undefined,
    endedAt: undefined,
    enqueueUntil: undefined,
  };
  rootQueue.set(key, row);
  for (const wake of database.rootQueueWatchers) wake();
  return { kind: "enqueued", row };
}

/** Removes a queued row — or, with a business key or a schedule's slot, keeps it `Cancelled` with no payload; the row as it was. */
function withdrawnRow(
  database: InMemoryDatabase,
  now: Date,
  root: QueuedRootExecution,
): QueuedRootExecution {
  const key = treeKeyOf(root.tenantId, root.executionId);
  if (!isKeptWithdrawn(root)) database.rootQueue.delete(key);
  else
    database.rootQueue.set(key, {
      ...root,
      status: ExecutionRecordStatus.Cancelled,
      payload: null,
      endedAt: now,
    });
  return root;
}

/** Whether a row is one of those `roots` names: its tenant, thread and workflow, and its owner unless any owner's are. */
const isOneOf = (roots: QueuedRootsOfThread, row: QueuedRootExecution): boolean =>
  row.tenantId === roots.tenantId &&
  row.threadId === roots.threadId &&
  row.workflow === roots.workflow &&
  (roots.anyOwner === true || row.ownerId === roots.ownerId);

/** The queued roots of a thread, withdrawn. */
export const withdrawnOfThreadIn = (
  database: InMemoryDatabase,
  now: Date,
  roots: QueuedRootsOfThread,
): readonly QueuedRootExecution[] =>
  [...database.rootQueue.values()]
    .filter((root) => root.status === ExecutionRecordStatus.Queued && isOneOf(roots, root))
    .map((root) => withdrawnRow(database, now, root));

/** The roots of a thread that are not over: `Queued` and `Running`. */
export const openOfThreadIn = (
  database: InMemoryDatabase,
  roots: QueuedRootsOfThread,
): readonly QueuedRootExecution[] =>
  [...database.rootQueue.values()].filter(
    (root) =>
      isOneOf(roots, root) &&
      (root.status === ExecutionRecordStatus.Queued ||
        root.status === ExecutionRecordStatus.Running),
  );

/** The business key taken from a root that is not erased: its row replays nothing. */
export function releasedKeyIn(
  database: InMemoryDatabase,
  root: { readonly tenantId: string; readonly executionId: string },
): void {
  const key = treeKeyOf(root.tenantId, root.executionId);
  const stored = database.rootQueue.get(key);
  if (stored !== undefined && stored.erased !== true)
    database.rootQueue.set(key, withoutKey(stored));
}

/** One queued root, withdrawn; `true` when this call did. */
export function withdrawnRootIn(
  database: InMemoryDatabase,
  now: Date,
  root: { readonly tenantId: string; readonly executionId: string },
): boolean {
  const stored = database.rootQueue.get(treeKeyOf(root.tenantId, root.executionId));
  if (stored?.status !== ExecutionRecordStatus.Queued) return false;
  withdrawnRow(database, now, stored);
  return true;
}

/**
 * The `Queued` roots a claim may take: not erased, within what the claiming build may start (`eligibility`), and — with `codecs`
 * (#1689) — neither unread by the claimer nor behind an unread root of their thread.
 */
export function claimableIn(
  database: InMemoryDatabase,
  eligibility: RootClaimEligibility | undefined,
  codecs: RootClaimCodecs | undefined,
): QueuedRootExecution[] {
  const rows = [...database.rootQueue.values()];
  const { unread, waiting } = skippedForCodecs(rows, codecs);
  return rows.filter(
    (root) =>
      root.status === ExecutionRecordStatus.Queued &&
      root.erased !== true &&
      mayClaimRoot(root, eligibility) &&
      !unread.includes(root) &&
      !waiting.includes(root),
  );
}

/** What a claim with `codecs` skips: how many roots, and the oldest `limit` unread ones (#1689). */
export function codecBlockedIn(
  database: InMemoryDatabase,
  codecs: RootClaimCodecs,
  limit: number,
): { readonly count: number; readonly rows: readonly QueuedRootExecution[] } {
  const { unread, waiting } = skippedForCodecs([...database.rootQueue.values()], codecs);
  return { count: unread.length + waiting.length, rows: unread.slice(0, limit) };
}

/** The rows of the roots that ended before `cutoff`, removed but for `kept` and a business key that still holds; how many went. */
export function sweptIn(
  database: InMemoryDatabase,
  cutoff: Date,
  kept: readonly KeptRoot[],
): number {
  const named = new Set(kept.map((root) => treeKeyOf(root.tenantId, root.executionId)));
  let count = 0;
  for (const [key, root] of [...database.rootQueue]) {
    const isEnded = root.endedAt !== undefined && root.endedAt.getTime() < cutoff.getTime();
    const isKept = root.idempotencyKeyDigest !== undefined && !isKeyExpired(root, cutoff);
    if (!isEnded || isKept || named.has(key)) continue;
    database.rootQueue.delete(key);
    count += 1;
  }
  return count;
}
