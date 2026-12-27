import { COLLECTED, livingMarks, markAfter } from "./fence-mark.js";
import { forgetTreeRefusalsIn } from "./in-memory-wake-refusals.js";
import { CLOSED_UNUSED, TreeGone, type ClaimedExecution } from "./tree-gone.js";
import {
  treeKeyOf,
  treeOfKey,
  type ExecutionLeaseRow,
  type InMemoryDatabase,
} from "./in-memory-database.js";
import {
  ErasureKind,
  ErasureStatus,
  isUnfinishedErasure,
  withoutSeal,
  type ErasureCancelOutcome,
  type ScopedTree,
} from "./execution-erasure.js";

/** What outlives a tree's rows (#1689): the last token of its collected lease row, and the token its fence row was collected at. */
export interface InMemoryTreeEnd {
  readonly endedToken?: number;
  readonly collectedBy?: number;
}

/** The reads and the call-off of the in-memory erasure state (#1471), each one synchronous step, so each is atomic. */

/**
 * Calls a request off while it is in phase 1 (`Blocked`): its status becomes `Cancelled` — which releases its
 * block, a block being an unfinished job — and its runner's epoch is raised, so a runner that is draining finds
 * its next save refused. Phase 2 and a completed request are refused; a cancelled one is `cancelled` again.
 */
export function cancelledInMemoryErasure(
  database: InMemoryDatabase,
  jobId: string,
): ErasureCancelOutcome {
  const row = database.erasureJobs.get(jobId);
  if (row === undefined) return { kind: "unknown" };
  if (row.job.status === ErasureStatus.Cancelled) return { kind: "cancelled", job: row.job };
  if (row.job.status !== ErasureStatus.Blocked) return { kind: "refused", status: row.job.status };
  const job = {
    ...withoutSeal(row.job),
    status: ErasureStatus.Cancelled,
    epoch: row.job.epoch + 1,
  };
  database.erasureJobs.set(jobId, { job, leaseUntil: 0 });
  return { kind: "cancelled", job };
}

/** Ends every unfinished actor request of a tenant: its erasure takes their rewrites, and a seal must not outlive them. */
export function abandonedInMemoryActorJobsOf(database: InMemoryDatabase, tenantId: string): void {
  for (const { job } of database.erasureJobs.values())
    if (
      job.selector.kind === ErasureKind.Actor &&
      job.selector.tenantId === tenantId &&
      isUnfinishedErasure(job.status)
    )
      database.erasureJobs.set(job.jobId, {
        job: { ...withoutSeal(job), status: ErasureStatus.Cancelled, epoch: job.epoch + 1 },
        leaseUntil: 0,
      });
}

/** The tenant's roots no fence row names (a claim that carried no key): found by `execution_ids`, with no keys. */
export function unkeyedTrees(
  database: InMemoryDatabase,
  tenantId: string,
  after: string | undefined,
): ScopedTree[] {
  return [...database.rootTenants].flatMap(([root, tenant]) =>
    tenant === tenantId &&
    // Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent: only caller scopedInMemoryTrees passes result to pageOfInMemoryTrees which re-filters with strict >
    root > (after ?? "") &&
    !database.treeFences.has(treeKeyOf(tenantId, root)) &&
    // #1689 review: a collected tree is no tree no key names
    !isInMemoryFenceCollected(database, { tenantId, rootExecutionId: root })
      ? [{ tenantId, rootExecutionId: root, isCancelRequested: false, isErased: false }]
      : // Stryker disable next-line ArrayDeclaration: equivalent: pageOfInMemoryTrees filters rootExecutionId > (after ?? "") which drops string elements
        [],
  );
}

export function markedInMemoryErased(
  database: InMemoryDatabase,
  tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
  now: number,
): boolean {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  forgetTreeRefusalsIn(database, tree);
  const stored = database.treeFences.get(key);
  const was = stored?.erasedAt !== undefined;
  // the free text of the row goes: the pause's reason and the pending directive (#1529); the framework's hold too
  // (#1604: an erased tree is held by nobody), its epoch and the fence kept — they only rise
  const { externalPause, ...rest } = stored ?? {};
  Reflect.deleteProperty(rest, "pendingSteer");
  Reflect.deleteProperty(rest, "hold");
  Reflect.deleteProperty(rest, "holdActionAt");
  database.treeFences.set(key, {
    ...rest,
    ...(externalPause === undefined ? {} : { externalPause: { mode: externalPause.mode } }),
    ...(rest.ownerId === undefined && tree.ownerId !== undefined ? { ownerId: tree.ownerId } : {}),
    ...(rest.threadId === undefined && tree.threadId !== undefined
      ? { threadId: tree.threadId }
      : {}),
    erasedAt: stored?.erasedAt ?? now,
  });
  return !was;
}

/**
 * What the GC of ended trees leaves of a tree in memory (#1689 review): what `sqlite-tree-ends.ts` keeps on a file — the
 * lease's last token once the sweep removed its lease row (the tree is then never taken again) and whether its fence row
 * went too (no listing, mark, steer or erasure brings one back) — by the lease key's tenant and id, never removed.
 */

interface LeaseKey {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** The tree the lease's execution was claimed under (itself for a root), `undefined` when its tenant never claimed the id. */
export function inMemoryTreeOfLease(
  database: InMemoryDatabase,
  lease: LeaseKey,
): LeaseKey | undefined {
  const root = database.executionIds.get(lease.rootExecutionId);
  // Stryker disable next-line ConditionalExpression: equivalent: rootTenants is Map<string, string> so rootTenants.get(undefined) !== lease.tenantId is always true
  return root === undefined || database.rootTenants.get(root) !== lease.tenantId
    ? undefined
    : { tenantId: lease.tenantId, rootExecutionId: root };
}

/** The lease's last token kept; `false` when the id was never claimed in this tenant (the lease row must then stay). */
export function markedInMemoryLeaseEnded(
  database: InMemoryDatabase,
  lease: LeaseKey,
  token: number,
): boolean {
  if (inMemoryTreeOfLease(database, lease) === undefined) return false;
  const key = treeKeyOf(lease.tenantId, lease.rootExecutionId);
  database.treeEnds.set(key, { ...database.treeEnds.get(key), endedToken: token });
  return true;
}

/**
 * Whether the sweep removed this key's lease, or the fence row of the tree it belongs to: a take of it is refused for good.
 * The second is a child's: one that never had a lease left no token of its own, and its tree's marks are gone.
 */
export function isInMemoryLeaseEnded(database: InMemoryDatabase, lease: LeaseKey): boolean {
  const own = database.treeEnds.get(treeKeyOf(lease.tenantId, lease.rootExecutionId));
  if (own?.endedToken !== undefined) return true;
  const tree = inMemoryTreeOfLease(database, lease);
  return tree !== undefined && isInMemoryFenceCollected(database, tree);
}

/**
 * The tree's fence row is being collected (#1689 re-review): from then on a payload write of it is refused. `mark` is the
 * sweep's own (#1689 security review): an overlapping sweep overwrites it, so the first neither removes the row nor lifts
 * the second's mark.
 */
export function markInMemoryFenceCollected(
  database: InMemoryDatabase,
  tree: LeaseKey,
  now: number,
): number {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const ended = database.treeEnds.get(key);
  const mark = markAfter(ended?.collectedBy, now);
  database.treeEnds.set(key, { ...ended, collectedBy: mark });
  return mark;
}

/** The fence row went: the tree is collected for good, by no sweep's mark (`COLLECTED`). */
export function settleInMemoryFenceCollected(database: InMemoryDatabase, tree: LeaseKey): void {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  database.treeEnds.set(key, { ...database.treeEnds.get(key), collectedBy: COLLECTED });
}

/** Whether the tree is still marked by this sweep's `mark`. */
export const isInMemoryMarkedBy = (
  database: InMemoryDatabase,
  tree: LeaseKey,
  mark: number,
): boolean =>
  database.treeEnds.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.collectedBy === mark;

/** The collection called off: only this sweep's mark, and only while the fence row is still there. */
export function unmarkInMemoryFenceCollected(
  database: InMemoryDatabase,
  tree: LeaseKey,
  mark: number,
): void {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const ended = database.treeEnds.get(key);
  if (ended?.collectedBy === mark && database.treeFences.has(key))
    database.treeEnds.set(key, { ...ended, collectedBy: -mark });
}

/** The marks that sweeps left which never settled, lifted: also on a row an open erasure blocks (`sqlite-fence-gc-rows.ts`). */
export function liftStaleMarks(database: InMemoryDatabase, now: number): void {
  const { from, to } = livingMarks(now);
  for (const [key, { collectedBy = COLLECTED }] of database.treeEnds)
    // Stryker disable next-line EqualityOperator: equivalent: collectedBy === 0 either has no fence row (no-op) or writes -0 (indistinguishable via ===, <, >, >=, Math.abs)
    if (collectedBy > COLLECTED && (collectedBy < from || collectedBy > to))
      unmarkInMemoryFenceCollected(database, treeOfKey(key), collectedBy);
}

/** Whether the tree is being or was collected: a payload write of it is refused. */
export const isInMemoryCollecting = (database: InMemoryDatabase, tree: LeaseKey): boolean =>
  (database.treeEnds.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.collectedBy ?? -1) >=
  COLLECTED;

/** Whether the tree's fence row was collected — marked and gone: no mark, claim, hold or erasure writes one again. */
export const isInMemoryFenceCollected = (database: InMemoryDatabase, tree: LeaseKey): boolean =>
  isInMemoryCollecting(database, tree) &&
  !database.treeFences.has(treeKeyOf(tree.tenantId, tree.rootExecutionId));

/** Whether the execution's tree takes no payload write any more: the marks `refusedIfGoneInMemory` reads, by any id of the tree. */
export function inMemoryTreeGone(
  database: InMemoryDatabase,
  { tenantId, executionId }: { readonly tenantId: string; readonly executionId: string },
): TreeGone | undefined {
  const id = { tenantId, rootExecutionId: executionId };
  const tree = inMemoryTreeOfLease(database, id) ?? id;
  const fence = database.treeFences.get(treeKeyOf(tenantId, tree.rootExecutionId));
  if (fence?.erasedAt !== undefined) return TreeGone.Erased;
  if (!isInMemoryCollecting(database, tree)) return undefined;
  return fence === undefined ? TreeGone.Collected : TreeGone.Collecting;
}

/**
 * Whether `acquire` refuses the key: its stored lease still held (live: `expiresAt > now`, #534) or retired (#520) — or,
 * with no lease row, a lease the sweep removed (#1689 review): a collected tree is never taken again, no token restarts at 1.
 */
export const isInMemoryTakeRefused = (
  database: InMemoryDatabase,
  lease: LeaseKey,
  stored: ExecutionLeaseRow | undefined,
  now: Date,
): boolean =>
  stored === undefined
    ? isInMemoryLeaseEnded(database, lease)
    : stored.isRetired === true ||
      (!stored.released && stored.lease.expiresAt.getTime() > now.getTime());

/**
 * A claimed id no execution ran under is closed (#1689, `closeUnusedExecutionId`): its last token says so (`CLOSED_UNUSED`), so it is
 * never taken, and its fence row counts as ended now. A key with a lease row, or whose lease the sweep removed, stays as it is.
 */
export function closedInMemoryUnused(
  database: InMemoryDatabase,
  { tenantId, executionId }: ClaimedExecution,
  now: number,
): void {
  const root = { tenantId, rootExecutionId: executionId };
  const key = treeKeyOf(tenantId, executionId);
  if (database.executionLeases.has(key) || isInMemoryLeaseEnded(database, root)) return;
  if (!markedInMemoryLeaseEnded(database, root, CLOSED_UNUSED)) return;
  const fence = database.treeFences.get(key);
  if (fence !== undefined) database.treeFences.set(key, { ...fence, leaseEndedAt: now });
}
