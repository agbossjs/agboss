import { ErasureInProgressError } from "../core/erasure-errors.js";
import {
  ErasureKind,
  ErasureStatus,
  blocksStart,
  selectorKeyOf,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ScopedTreePage,
  type StartKeys,
} from "./execution-erasure.js";
import type { ExecutionIdentity } from "./execution-lease-contract.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";

/**
 * The erasure state of the in-memory lease store (#1471, ADR-0037): jobs and their blocks (a block
 * is an unfinished job of a scope), the claim's check, the trees of a scope and `erased_at` — each
 * one synchronous step, so each is atomic.
 */

const isBlocking = (job: ErasureJob): boolean =>
  job.status !== ErasureStatus.Completed && job.selector.kind !== ErasureKind.Actor;

/** Whether an unfinished erasure blocks a start with these keys. */
export function isStartBlockedInMemory(database: InMemoryDatabase, start: StartKeys): boolean {
  for (const { job } of database.erasureJobs.values())
    if (isBlocking(job) && blocksStart(job.selector as ErasureScope, start)) return true;
  return false;
}

/** The keys a claim carries; a child's missing ones are its root's, from the root's fence row. */
function keysOf(database: InMemoryDatabase, identity: ExecutionIdentity): StartKeys {
  const root = identity.rootExecutionId ?? identity.executionId;
  const given = {
    tenantId: identity.tenantId,
    ownerId: identity.ownerId,
    threadId: identity.threadId,
  };
  if (root === identity.executionId) return given;
  const fence = database.treeFences.get(treeKeyOf(identity.tenantId, root));
  return {
    ...given,
    ownerId: given.ownerId ?? fence?.ownerId,
    threadId: given.threadId ?? fence?.threadId,
  };
}

/** The owner and thread a claim names, kept on the root's fence row beside any it had. */
function recordedKeys(
  database: InMemoryDatabase,
  identity: ExecutionIdentity,
  keys: StartKeys,
): void {
  if (keys.ownerId === undefined && keys.threadId === undefined) return;
  const rootKey = treeKeyOf(identity.tenantId, identity.rootExecutionId ?? identity.executionId);
  const fence = database.treeFences.get(rootKey);
  database.treeFences.set(rootKey, {
    ...fence,
    ...(fence?.ownerId === undefined && keys.ownerId !== undefined
      ? { ownerId: keys.ownerId }
      : {}),
    ...(fence?.threadId === undefined && keys.threadId !== undefined
      ? { threadId: keys.threadId }
      : {}),
  });
}

/** The claim: `true` when the id is new, `ErasureInProgressError` while its keys are blocked. */
export function claimedInMemoryWithKeys(
  database: InMemoryDatabase,
  identity: ExecutionIdentity,
): boolean {
  const keys = keysOf(database, identity);
  if (isStartBlockedInMemory(database, keys)) throw new ErasureInProgressError();
  const isNew = !database.executionIds.has(identity.executionId);
  database.executionIds.add(identity.executionId);
  recordedKeys(database, identity, keys);
  return isNew;
}

export function openedInMemoryErasure(
  database: InMemoryDatabase,
  request: ErasureOpen,
  now: number,
): ErasureJob {
  const key = selectorKeyOf(request.selector);
  for (const { job } of database.erasureJobs.values())
    if (job.status !== ErasureStatus.Completed && selectorKeyOf(job.selector) === key) return job;
  const job: ErasureJob = {
    jobId: request.jobId,
    selector: request.selector,
    status: ErasureStatus.Blocked,
    options: request.options,
    state: "{}",
    createdAt: now,
    epoch: 0,
  };
  database.erasureJobs.set(job.jobId, { job, leaseUntil: 0 });
  return job;
}

export function claimedInMemoryJob(
  database: InMemoryDatabase,
  jobId: string,
  until: { readonly now: number; readonly duration: number },
): ErasureJob | undefined {
  const row = database.erasureJobs.get(jobId);
  if (row === undefined || row.job.status === ErasureStatus.Completed) return undefined;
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
  if (row === undefined || row.job.status === ErasureStatus.Completed) return false;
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
  if (row === undefined || row.job.status === ErasureStatus.Completed) return false;
  if (row.job.epoch !== job.epoch) return false;
  database.erasureJobs.set(job.jobId, {
    job: { ...row.job, status: ErasureStatus.Completed, state: report },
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
    .sort((a, b) => (a.rootExecutionId < b.rootExecutionId ? -1 : 1));
  const items = found.slice(0, page.limit);
  const last = items.at(-1);
  return found.length > page.limit && last !== undefined
    ? { items, next: last.rootExecutionId }
    : { items };
}

export function markedInMemoryErased(
  database: InMemoryDatabase,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  now: number,
): boolean {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  const was = stored?.erasedAt !== undefined;
  const { externalPause, ...rest } = stored ?? {};
  database.treeFences.set(key, {
    ...rest,
    ...(externalPause === undefined ? {} : { externalPause: { mode: externalPause.mode } }),
    erasedAt: stored?.erasedAt ?? now,
  });
  return !was;
}
