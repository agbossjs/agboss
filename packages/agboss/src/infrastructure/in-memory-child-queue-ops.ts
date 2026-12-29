import type { ChildClaimEligibility } from "./child-claim.js";
import {
  canRequeue,
  claimedRow,
  fairClaimOrder,
  generalClaimable,
  isolatedClaimable,
} from "./child-queue-order.js";
import { byBytes } from "./text-order.js";
import type { ChildExecutionEnd, OpenChildPage, WithdrawalLease } from "./child-queue-results.js";
import { refusedUnlessHeld } from "./child-withdrawal.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { isGoneInMemory, refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { givenBackIn } from "./in-memory-queue-levels.js";
import { anyUnderCap, fairlyClaimed, fairlyListed } from "./in-memory-tenant-queue.js";
import type { QueuedChildExecution } from "./queued-child-execution.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";

/** What the in-memory child queue writes, on the instance's database: each one synchronous step, so each is atomic. */

/** `ChildExecutionQueueRepository.saveIfAbsent`: a claim queued again gives its tenant back what it was charged (#1616). */
export function savedChildIn(database: InMemoryDatabase, child: QueuedChildExecution): boolean {
  refusedIfGoneInMemory(database, child, "saveQueuedChild");
  const key = treeKeyOf(child.tenantId, child.executionId);
  const stored = database.childQueue.get(key);
  if (stored !== undefined && !canRequeue(stored, child)) return false;
  if (stored?.status === ExecutionRecordStatus.Running) givenBackIn(database, "child", stored);
  database.childQueue.set(key, {
    ...child,
    status: ExecutionRecordStatus.Queued,
    instanceId: undefined,
    claimedAt: undefined,
    endedAt: undefined,
    failure: undefined,
    isWaiting: undefined,
    waitingToken: stored?.waitingToken,
    fairCharge: undefined,
  });
  return true;
}

/**
 * `ChildExecutionQueueRepository.requeueIfClaimed` of the child `key`: only the claim made at `claimedAt`, of a tree that is not gone.
 * Its tenant gets back what it was charged (#1616); `waitingToken` stays, it refuses a former holder's late mark.
 */
export function requeuedChildIn(
  database: InMemoryDatabase,
  key: string,
  { claimedAt, queuedAt }: { readonly claimedAt: Date; readonly queuedAt: Date },
): boolean {
  const stored = database.childQueue.get(key);
  if (
    stored?.status !== ExecutionRecordStatus.Running ||
    stored.claimedAt?.getTime() !== claimedAt.getTime() ||
    isGoneInMemory(database, stored)
  )
    return false;
  givenBackIn(database, "child", stored);
  database.childQueue.set(key, {
    ...stored,
    status: ExecutionRecordStatus.Queued,
    queuedAt,
    instanceId: undefined,
    claimedAt: undefined,
    isWaiting: undefined,
    fairCharge: undefined,
  });
  return true;
}

/** Who claims, what its build may continue, how the tenants share and when. */
export interface InMemoryChildClaim {
  readonly instanceId: string;
  readonly eligibility: ChildClaimEligibility | undefined;
  readonly fairness: QueueClaimFairness | undefined;
  readonly now: Date;
}

/** `ChildExecutionQueueRepository.claimFirstByStatusQueuedOrderByDepthDesc`. */
export function claimedChildIn(
  database: InMemoryDatabase,
  claim: InMemoryChildClaim,
): QueuedChildExecution | undefined {
  const { instanceId, eligibility, fairness, now } = claim;
  const queued = generalClaimable(database.childQueue.values(), instanceId, eligibility);
  // a fair claim ends every tie by the id; the order of 0.1.3 leaves it to the order queued
  if (fairness !== undefined) queued.sort(fairClaimOrder);
  const first = fairlyClaimed(database, queued, {
    fairness,
    now,
    queue: "child",
    rows: database.childQueue.values(),
  });
  if (first === undefined) return undefined;
  const claimed = claimedRow(first, instanceId, now);
  database.childQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
  return claimed;
}

/** `ChildExecutionQueueRepository.hasClaimable`. */
export function hasClaimableChildIn(
  database: InMemoryDatabase,
  { instanceId, eligibility, fairness, now }: InMemoryChildClaim,
): boolean {
  const queued = generalClaimable(database.childQueue.values(), instanceId, eligibility);
  return fairness === undefined
    ? queued.length > 0
    : anyUnderCap(database, queued, { fairness, now });
}

/** The end of a child `end.instanceId` claimed, at `end.at`: `false` when it is not its claim any more. */
export function endedChildIn(
  database: InMemoryDatabase,
  key: string,
  end: ChildExecutionEnd & { readonly instanceId: string; readonly at: Date },
): boolean {
  const stored = database.childQueue.get(key);
  if (stored?.status !== ExecutionRecordStatus.Running || stored.instanceId !== end.instanceId)
    return false;
  database.childQueue.set(key, {
    ...stored,
    status: end.status,
    endedAt: end.at,
    failure: end.failure,
    isWaiting: undefined,
    fairCharge: undefined,
  });
  return true;
}

/** `ChildExecutionQueueRepository.findQueuedIsolatedWorkerChildren`. */
export function listedIsolatedIn(
  database: InMemoryDatabase,
  limit: number,
  { eligibility, fairness, now }: Omit<InMemoryChildClaim, "instanceId">,
): readonly QueuedChildExecution[] {
  const queued = isolatedClaimable(database.childQueue.values(), eligibility);
  if (fairness === undefined) return queued.slice(0, limit);
  queued.sort(fairClaimOrder);
  return fairlyListed(database, queued, { fairness, now, limit });
}

/** `ChildExecutionQueueRepository.claimIsolatedWorkerByTenantIdAndExecutionId` of the child `key`: the fair claim of that one row. */
export function claimedIsolatedIn(
  database: InMemoryDatabase,
  key: string,
  { instanceId, eligibility, fairness, now }: InMemoryChildClaim,
): QueuedChildExecution | undefined {
  const stored = database.childQueue.get(key);
  const queued = isolatedClaimable(stored === undefined ? [] : [stored], eligibility);
  const child = fairlyClaimed(database, queued, {
    fairness,
    now,
    queue: "child",
    rows: database.childQueue.values(),
  });
  if (child === undefined) return undefined;
  const claimed = claimedRow(child, instanceId, now);
  database.childQueue.set(key, claimed);
  return claimed;
}

/** `ChildExecutionQueueRepository.hasQueuedUnderCap`. */
export function hasChildUnderCap(
  database: InMemoryDatabase,
  claim: { readonly fairness: QueueClaimFairness; readonly now: Date },
): boolean {
  const queued = [...database.childQueue.values()].filter(
    (child) => child.status === ExecutionRecordStatus.Queued,
  );
  return anyUnderCap(database, queued, claim);
}

/** `ChildExecutionQueueRepository.findOpen`: `queued` and `running` children, ordered by `(tenantId, executionId)` bytes. */
export function openChildrenPageIn(
  database: InMemoryDatabase,
  limit: number,
  after = "",
): OpenChildPage {
  const { Queued, Running } = ExecutionRecordStatus;
  const open = [...database.childQueue]
    .filter(([, { status }]) => status === Queued || status === Running)
    .filter(([key]) => byBytes(key, after) > 0)
    .sort(([first], [second]) => byBytes(first, second));
  const page = open.slice(0, limit);
  const last = page.at(-1)?.[0];
  return {
    items: page.map(([, { tenantId, executionId, rootExecutionId }]) => ({
      tenantId,
      executionId,
      rootExecutionId,
    })),
    ...(open.length > limit && last !== undefined ? { nextCursor: last } : {}),
  };
}

/** `withdrawByTenantIdAndExecutionIdIfQueued`: the queued child's row removed, whether it was; the parent's lease first, when it is given (#1897). */
export function withdrawnChildIn(
  database: InMemoryDatabase,
  child: { readonly tenantId: string; readonly executionId: string },
  lease: WithdrawalLease | undefined,
  now: Date,
): boolean {
  if (lease !== undefined) {
    const { leaseExecutionId, token } = lease;
    const row = database.executionLeases.get(treeKeyOf(child.tenantId, leaseExecutionId));
    const isHeld = row?.released === false && row.lease.expiresAt > now;
    refusedUnlessHeld(child.tenantId, lease, isHeld && row.lease.token === token, row?.lease.token);
  }
  const key = treeKeyOf(child.tenantId, child.executionId);
  if (database.childQueue.get(key)?.status !== ExecutionRecordStatus.Queued) return false;
  return database.childQueue.delete(key);
}
