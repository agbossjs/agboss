import { forgetTreeRefusalsIn } from "./in-memory-wake-refusals.js";
import { ActorKeyMismatchError } from "../core/erasure-errors.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import {
  ErasureKind,
  ErasureStatus,
  isUnfinishedErasure,
  withoutSeal,
  type ErasureCancelOutcome,
  type ErasureOpen,
  type ScopedTree,
} from "./execution-erasure.js";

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

/** A tenant that has a rewrite this instance's keys cannot read refuses a new actor request (fail closed). */
export function refusedIfUnreadable(database: InMemoryDatabase, request: ErasureOpen): void {
  if (
    request.actor !== undefined &&
    database.actors.hasUnreadable(request.selector.tenantId, request.actor.rewrites[0].keyChecks)
  )
    throw new ActorKeyMismatchError();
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
    root > (after ?? "") &&
    !database.treeFences.has(treeKeyOf(tenantId, root))
      ? [{ tenantId, rootExecutionId: root, isCancelRequested: false, isErased: false }]
      : [],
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
