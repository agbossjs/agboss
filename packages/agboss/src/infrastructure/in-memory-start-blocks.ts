import { erasedFencedOf } from "../app/cancel-fenced.js";
import { ErasureInProgressError } from "../core/erasure-errors.js";
import {
  ErasureKind,
  blocksStart,
  isUnfinishedErasure,
  type ErasureJob,
  type ErasureScope,
  type StartKeys,
} from "./execution-erasure.js";
import type { ExecutionIdentity } from "./execution-lease-contract.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";

/** What an erasure keeps from beginning, in memory (#1471, ADR-0037): `isStartBlocked` of `sqlite-erasure-claim.ts` on a file. */

const isBlocking = (job: ErasureJob): boolean =>
  isUnfinishedErasure(job.status) && job.selector.kind !== ErasureKind.Actor;

/** Whether an unfinished erasure blocks a start with these keys. */
export function isStartBlockedInMemory(database: InMemoryDatabase, start: StartKeys): boolean {
  for (const { job } of database.erasureJobs.values())
    if (isBlocking(job) && blocksStart(job.selector as ErasureScope, start)) return true;
  return false;
}

/**
 * Refuses a claim that begins in `tree` — with the claim's own keys or the keys its row has — while an unfinished erasure blocks
 * them, and for good once the tree is erased.
 */
export function assertStartable(
  database: InMemoryDatabase,
  { tenantId, rootExecutionId }: ExecutionTree,
  claim: Pick<ExecutionIdentity, "executionId" | "ownerId" | "threadId">,
): void {
  const { executionId, ownerId, threadId } = claim;
  const fence = database.treeFences.get(treeKeyOf(tenantId, rootExecutionId));
  if (fence?.erasedAt !== undefined)
    throw erasedFencedOf({
      scopeKey: "claim",
      tenantId,
      leaseExecutionId: executionId,
      rootExecutionId,
      token: 0,
      name: "claimExecutionId",
    });
  const known = { tenantId, ownerId: fence?.ownerId, threadId: fence?.threadId };
  if (
    isStartBlockedInMemory(database, { tenantId, ownerId, threadId }) ||
    // Stryker disable next-line ConditionalExpression: equivalent: when fence is undefined known only matches Tenant scope which the first disjunct already matched
    (fence !== undefined && isStartBlockedInMemory(database, known))
  )
    throw new ErasureInProgressError();
}
