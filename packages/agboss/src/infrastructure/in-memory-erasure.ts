import { erasedFencedOf } from "../app/cancel-fenced.js";
import { ErasureInProgressError } from "../core/erasure-errors.js";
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
  type ScopedTreePage,
  type StartKeys,
} from "./execution-erasure.js";
import type { ExecutionIdentity } from "./execution-lease-contract.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { unkeyedTrees } from "./in-memory-erasure-reach.js";

/**
 * The erasure state of the in-memory lease store (#1471, ADR-0037): jobs and their blocks (a block
 * is an unfinished job of a scope), the claim's check, the trees of a scope and `erased_at` — each
 * one synchronous step, so each is atomic.
 */

const isBlocking = (job: ErasureJob): boolean =>
  isUnfinishedErasure(job.status) && job.selector.kind !== ErasureKind.Actor;

/** Whether an unfinished erasure blocks a start with these keys. */
export function isStartBlockedInMemory(database: InMemoryDatabase, start: StartKeys): boolean {
  for (const { job } of database.erasureJobs.values())
    if (isBlocking(job) && blocksStart(job.selector as ErasureScope, start)) return true;
  return false;
}

/**
 * Whether the claim writes the root's fence row: only a claim that carries a key does. A tree claimed with none
 * (a thread minted afterwards, whose claim is refused or exhausted) has no row — it is found by `execution_ids`.
 */
const writesFenceRow = (identity: ExecutionIdentity): boolean =>
  identity.ownerId !== undefined || identity.threadId !== undefined;

/** The owner and thread a claim names, kept on the root's fence row beside any it had. */
function recordedKeys(database: InMemoryDatabase, identity: ExecutionIdentity, root: string): void {
  if (!writesFenceRow(identity)) return;
  const rootKey = treeKeyOf(identity.tenantId, root);
  const fence = database.treeFences.get(rootKey);
  database.treeFences.set(rootKey, {
    ...fence,
    ...(fence?.ownerId === undefined && identity.ownerId !== undefined
      ? { ownerId: identity.ownerId }
      : {}),
    ...(fence?.threadId === undefined && identity.threadId !== undefined
      ? { threadId: identity.threadId }
      : {}),
  });
}

/** The claim: `true` when the id is new, `ErasureInProgressError` while its keys are blocked, `ExecutionError.Erased` for an erased tree. */
export function claimedInMemoryWithKeys(
  database: InMemoryDatabase,
  identity: ExecutionIdentity,
): boolean {
  const root = identity.rootExecutionId ?? identity.executionId;
  const { tenantId, ownerId, threadId } = identity;
  const fence = database.treeFences.get(treeKeyOf(tenantId, root));
  if (fence?.erasedAt !== undefined)
    throw erasedFencedOf({
      scopeKey: "claim",
      tenantId,
      leaseExecutionId: identity.executionId,
      rootExecutionId: root,
      token: 0,
      name: "claimExecutionId",
    });
  if (
    isStartBlockedInMemory(database, { tenantId, ownerId, threadId }) ||
    (fence !== undefined &&
      isStartBlockedInMemory(database, {
        tenantId,
        ownerId: fence.ownerId,
        threadId: fence.threadId,
      }))
  )
    throw new ErasureInProgressError();
  const isNew = !database.executionIds.has(identity.executionId);
  if (isNew) database.executionIds.set(identity.executionId, root);
  if (!database.rootTenants.has(root)) database.rootTenants.set(root, tenantId);
  recordedKeys(database, identity, root);
  return isNew;
}

export function openedInMemoryErasure(
  database: InMemoryDatabase,
  request: ErasureOpen,
  now: number,
): ErasureJob {
  for (const { job } of database.erasureJobs.values())
    if (isUnfinishedErasure(job.status) && isRequestedJob(job, request)) return job;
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
    database.actors.record(request.selector.tenantId, request.actor.rewrite);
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
  const found = [...database.treeFences.entries()]
    .flatMap(([key, row]) => {
      const [tenantId = "", rootExecutionId = ""] = key.split("\u0000");
      const keys = { tenantId, ownerId: row.ownerId, threadId: row.threadId };
      const isIn =
        scope.kind === ErasureKind.Tenant
          ? tenantId === scope.tenantId
          : tenantId === scope.tenantId && blocksStart(scope, keys);
      return isIn && rootExecutionId > (page.after ?? "")
        ? [
            {
              tenantId,
              rootExecutionId,
              ...(row.ownerId === undefined ? {} : { ownerId: row.ownerId }),
              ...(row.threadId === undefined ? {} : { threadId: row.threadId }),
              isCancelRequested: row.cancelRequestedAt !== undefined,
              isErased: row.erasedAt !== undefined,
            },
          ]
        : [];
    })
    .concat(
      scope.kind === ErasureKind.Tenant ? unkeyedTrees(database, scope.tenantId, page.after) : [],
    )
    .sort((a, b) => (a.rootExecutionId < b.rootExecutionId ? -1 : 1));
  const items = found.slice(0, page.limit);
  const last = items.at(-1);
  return found.length > page.limit && last !== undefined
    ? { items, next: last.rootExecutionId }
    : { items };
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
  const stored = database.treeFences.get(key);
  const was = stored?.erasedAt !== undefined;
  const { externalPause, ...rest } = stored ?? {};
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
