import { ErasureKind, type ErasureScope } from "./execution-erasure.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import {
  chargedState,
  chargedWeightOf,
  fairlyFirst,
  keepsVirtualTime,
  type FairView,
  type QueueClaimFairness,
} from "./tenant-fairness.js";

/** What the in-memory queues keep for the fair claim (#1616): each tenant's virtual time, and the counts the cap reads. Synchronous, so atomic. */

/** How many rows of `tenantId` are `Running` in the root queue and the child queue together: the cap's live count, never a counter. */
export function runningOfTenant(database: InMemoryDatabase, tenantId: string): number {
  let running = 0;
  for (const queue of [database.rootQueue, database.childQueue])
    for (const row of queue.values())
      if (row.tenantId === tenantId && row.status === ExecutionRecordStatus.Running) running += 1;
  return running;
}

/** What a fair claim at `now` reads of the database. */
export const fairViewOf = (
  database: InMemoryDatabase,
  fairness: QueueClaimFairness,
  now: Date,
): FairView => ({
  fairness,
  now: now.getTime(),
  stateOf: (tenantId) => database.tenantQueueState.get(tenantId),
  runningOf: (tenantId) => runningOfTenant(database, tenantId),
});

/** The claim of a row of `tenantId` and `weight`, charged to the tenant — only for a strategy that keeps a virtual time. */
export function chargedIn(
  database: InMemoryDatabase,
  claimed: { readonly tenantId: string; readonly weight: number | undefined },
  fairness: QueueClaimFairness | undefined,
  now: Date,
): void {
  if (fairness === undefined || !keepsVirtualTime(fairness)) return;
  const weight = chargedWeightOf(fairness.strategy, claimed.weight);
  database.tenantQueueState.set(
    claimed.tenantId,
    chargedState(database.tenantQueueState.get(claimed.tenantId), now, weight),
  );
}

/**
 * The tenant's virtual time under an erasure (#1616, `tenant_queue_state` of the data maps): keyed by the tenant alone, so a
 * tenant's erasure deletes it and an owner's or a thread's does not reach it. Both queues' executors run it; the second finds none.
 */
export function erasedTenantQueueState(
  database: InMemoryDatabase,
  scope: ErasureScope,
): { readonly erased: Record<string, number>; readonly notSelected: string[] } {
  if (scope.kind !== ErasureKind.Tenant) return { erased: {}, notSelected: ["tenant_queue_state"] };
  return {
    erased: { tenant_queue_state: database.tenantQueueState.delete(scope.tenantId) ? 1 : 0 },
    notSelected: [],
  };
}

/**
 * The row of `queued` — in the order of 0.1.3 — a claim takes, and its tenant charged for it: the first of them without a
 * `fairness`, the one the strategy serves (and the cap and the exclusion allow) with one. `undefined` when none may be claimed.
 */
export function fairlyClaimed<
  T extends { readonly tenantId: string; readonly tenantWeight?: number | undefined },
>(
  database: InMemoryDatabase,
  queued: readonly T[],
  depthOf: (row: T) => number,
  claim: { readonly fairness: QueueClaimFairness | undefined; readonly now: Date },
): T | undefined {
  const { fairness, now } = claim;
  const first =
    fairness === undefined
      ? queued[0]
      : fairlyFirst(queued, depthOf, fairViewOf(database, fairness, now));
  if (first !== undefined)
    chargedIn(database, { tenantId: first.tenantId, weight: first.tenantWeight }, fairness, now);
  return first;
}

/** How many tenants have a `Queued` or `Running` row in either queue: `agboss.cluster.queue.tenants_active`. */
export function activeTenantsIn(database: InMemoryDatabase): number {
  const tenants = new Set<string>();
  for (const queue of [database.rootQueue, database.childQueue])
    for (const row of queue.values())
      if (
        row.status === ExecutionRecordStatus.Queued ||
        row.status === ExecutionRecordStatus.Running
      )
        tenants.add(row.tenantId);
  return tenants.size;
}
