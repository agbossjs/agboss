import { isInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import { ActorKeyMismatchError } from "../core/erasure-errors.js";
import {
  ErasureKind,
  ErasureStatus,
  blocksStart,
  isUnfinishedErasure,
  withoutSeal,
  isRequestedJob,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ScopedTree,
  type ScopedTreePage,
  type TreeKeys,
} from "./execution-erasure.js";
import type { ExecutionIdentity } from "./execution-lease-contract.js";
import { compareText } from "./in-memory-erase.js";
import {
  treeKeyOf,
  treeOfKey,
  type InMemoryDatabase,
  type TreeFenceRow,
} from "./in-memory-database.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { assertStartable } from "./in-memory-start-blocks.js";
import { assertInMemoryForkable, linkedToInMemorySource } from "./in-memory-fork-claims.js";
import { abandonedInMemoryActorJobsOf, unkeyedTrees } from "./in-memory-erasure-reach.js";

/**
 * The erasure state of the in-memory lease store (#1471, ADR-0037): jobs and their blocks (a block
 * is an unfinished job of a scope), the claim's check, the trees of a scope and `erased_at` — each
 * one synchronous step, so each is atomic.
 */

/** The owner and thread of a tree, kept on its fence row beside any it had. */
export function keptInMemoryKeys(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  { ownerId, threadId }: Pick<TreeKeys, "ownerId" | "threadId">,
): void {
  if (ownerId === undefined && threadId === undefined) return;
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const fence = database.treeFences.get(key);
  database.treeFences.set(key, {
    ...fence,
    ...(fence?.ownerId === undefined && ownerId !== undefined ? { ownerId } : {}),
    ...(fence?.threadId === undefined && threadId !== undefined ? { threadId } : {}),
  });
}

/** The claim: `true` when the id is new, `ErasureInProgressError` while its keys are blocked, `ExecutionError.Erased` for an erased tree. */
export function claimedInMemoryWithKeys(
  database: InMemoryDatabase,
  identity: ExecutionIdentity,
): boolean {
  const root = identity.rootExecutionId ?? identity.executionId;
  const { tenantId } = identity;
  // #1689 re-review: a collected tree is over and holds nothing — no claim under it writes its fence row again
  if (isInMemoryFenceCollected(database, { tenantId, rootExecutionId: root })) return false;
  assertStartable(database, { tenantId, rootExecutionId: root }, identity);
  const isNew = !database.executionIds.has(identity.executionId);
  const tree = { tenantId, rootExecutionId: root };
  // an id already taken is nobody's fork: the claim is refused, and the execution that has it keeps its own origin
  const origin = isNew ? identity.forkedFrom : undefined;
  if (origin !== undefined) assertInMemoryForkable(database, tree, origin);
  if (isNew) database.executionIds.set(identity.executionId, root);
  if (!database.rootTenants.has(root)) database.rootTenants.set(root, tenantId);
  // a tree claimed with no key (a thread minted afterwards) has no row unless it is a fork: it is found by `execution_ids`
  keptInMemoryKeys(database, tree, identity);
  if (origin !== undefined) linkedToInMemorySource(database, tree, origin);
  return isNew;
}

/** A tenant that has a rewrite this instance's keys cannot read refuses a new actor request (fail closed). */
function refusedIfUnreadable(database: InMemoryDatabase, request: ErasureOpen): void {
  if (
    request.actor !== undefined &&
    database.actors.hasUnreadable(request.selector.tenantId, request.actor.rewrites[0].keyChecks)
  )
    throw new ActorKeyMismatchError();
}

export function openedInMemoryErasure(
  database: InMemoryDatabase,
  request: ErasureOpen,
  now: number,
): ErasureJob {
  refusedIfUnreadable(database, request);
  for (const { job } of database.erasureJobs.values())
    if (isUnfinishedErasure(job.status) && isRequestedJob(job, request)) return job;
  if (request.selector.kind === ErasureKind.Tenant)
    abandonedInMemoryActorJobsOf(database, request.selector.tenantId);
  const job: ErasureJob = {
    jobId: request.jobId,
    selector: request.selector,
    // an actor request blocks nothing and drains nothing: it starts in phase 2
    status:
      request.selector.kind === ErasureKind.Actor ? ErasureStatus.Erasing : ErasureStatus.Blocked,
    options: request.options,
    state: "{}",
    createdAt: now,
    epoch: 0,
    ...(request.actor === undefined ? {} : { sealedActorId: request.actor.sealedActorId }),
  };
  if (request.actor !== undefined)
    database.actors.record(request.selector.tenantId, request.actor.rewrites);
  database.erasureJobs.set(job.jobId, { job, leaseUntil: 0 });
  return job;
}

export function claimedInMemoryJob(
  database: InMemoryDatabase,
  jobId: string,
  until: { readonly now: number; readonly duration: number },
): ErasureJob | undefined {
  const row = database.erasureJobs.get(jobId);
  if (row === undefined || !isUnfinishedErasure(row.job.status)) return undefined;
  if (row.leaseUntil > until.now) return undefined;
  const job = { ...row.job, epoch: row.job.epoch + 1 };
  database.erasureJobs.set(jobId, { job, leaseUntil: until.now + until.duration });
  return job;
}

export function savedInMemoryJobState(
  database: InMemoryDatabase,
  job: ErasureJob,
  next: { readonly status: ErasureStatus; readonly state: string },
  until: { readonly now: number; readonly duration: number },
): boolean {
  const row = database.erasureJobs.get(job.jobId);
  if (row === undefined || !isUnfinishedErasure(row.job.status)) return false;
  if (row.job.epoch !== job.epoch || row.leaseUntil <= until.now) return false;
  database.erasureJobs.set(job.jobId, {
    job: { ...row.job, ...next },
    leaseUntil: until.now + until.duration,
  });
  return true;
}

export function finishedInMemoryJob(
  database: InMemoryDatabase,
  job: ErasureJob,
  report: string,
): boolean {
  const row = database.erasureJobs.get(job.jobId);
  if (row === undefined || !isUnfinishedErasure(row.job.status)) return false;
  if (row.job.epoch !== job.epoch) return false;
  database.erasureJobs.set(job.jobId, {
    job: { ...withoutSeal(row.job), status: ErasureStatus.Completed, state: report },
    leaseUntil: 0,
  });
  return true;
}

export function scopedInMemoryTrees(
  database: InMemoryDatabase,
  scope: ErasureScope,
  page: { readonly after?: string | undefined; readonly limit: number },
): ScopedTreePage {
  const found = [...database.treeFences].filter(([key, row]) => {
    const { tenantId } = treeOfKey(key);
    return blocksStart(scope, { tenantId, ownerId: row.ownerId, threadId: row.threadId });
  });
  const unkeyed =
    // Stryker disable next-line ArrayDeclaration: equivalent: pageOfInMemoryTrees filters rootExecutionId > (page.after ?? "") which drops string elements
    scope.kind === ErasureKind.Tenant ? unkeyedTrees(database, scope.tenantId, page.after) : [];
  return pageOfInMemoryTrees(found, page, unkeyed);
}

/** One page of the trees of these fence rows (and of `more`), ordered by root. */
export function pageOfInMemoryTrees(
  rows: readonly (readonly [string, TreeFenceRow])[],
  page: { readonly after?: string | undefined; readonly limit: number },
  // Stryker disable next-line ArrayDeclaration: equivalent: pageOfInMemoryTrees filters rootExecutionId > (page.after ?? "") which drops string elements
  more: readonly ScopedTree[] = [],
): ScopedTreePage {
  const found = rows
    .map(([key, row]): ScopedTree => ({
      ...treeOfKey(key),
      ...(row.ownerId === undefined ? {} : { ownerId: row.ownerId }),
      ...(row.threadId === undefined ? {} : { threadId: row.threadId }),
      isCancelRequested: row.cancelRequestedAt !== undefined,
      isErased: row.erasedAt !== undefined,
    }))
    .concat(more)
    .filter(({ rootExecutionId }) => rootExecutionId > (page.after ?? ""))
    .sort((a, b) => compareText(a.rootExecutionId, b.rootExecutionId));
  const items = found.slice(0, page.limit);
  const last = items.at(-1);
  return found.length > page.limit && last !== undefined
    ? { items, next: last.rootExecutionId }
    : { items };
}
