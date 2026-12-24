import { EXECUTION_LEASE } from "../app/lease-fence.js";
import { ErasureKind, type ErasureScope } from "./execution-erasure.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { compareText } from "./in-memory-erase.js";
import {
  advancedTime,
  chargedState,
  chargeOf,
  fairlyFirst,
  fairlyRanked,
  keepsVirtualTime,
  mayClaimFairly,
  shareOf,
  virtualStartOf,
  type FairView,
  type QueueClaimFairness,
} from "./tenant-fairness.js";

/** What the in-memory queues keep for the fair claim (#1616): each tenant's virtual time, and the counts the cap reads. Synchronous, so atomic. */

/** What the count reads of a row of either queue. */
interface CountedRow {
  readonly tenantId: string;
  readonly executionId: string;
  readonly rootExecutionId?: string | undefined;
  readonly status: ExecutionRecordStatus;
  readonly claimedAt?: Date | undefined;
  readonly isWaiting?: boolean | undefined;
}

/** Whether the lease of the row says someone moves it now; `undefined` when no lease row speaks of it. */
function isLeased(database: InMemoryDatabase, row: CountedRow, now: number): boolean | undefined {
  const stored = database.executionLeases.get(treeKeyOf(row.tenantId, row.executionId));
  return stored && !stored.released && stored.lease.expiresAt.getTime() > now;
}

/** Whether the row's tree is frozen by the framework's hold (#1458). */
const isHeld = (database: InMemoryDatabase, row: CountedRow): boolean =>
  database.treeFences.get(treeKeyOf(row.tenantId, row.rootExecutionId ?? row.executionId))?.hold !==
  undefined;

/**
 * Whether a row is at work now: moved under a live lease — a claimed one, or a paused one an answer resumed — and neither waiting for
 * its remote children nor in a held tree. A claim is at work before its worker took the lease, for a lease's length: one with no
 * lease after that is a dead worker's. `areLeasesElsewhere`: no lease row will ever say so, and a claimed row counts until it ends.
 */
function isAtWork(
  database: InMemoryDatabase,
  row: CountedRow,
  { now, areLeasesElsewhere }: { readonly now: number; readonly areLeasesElsewhere: boolean },
): boolean {
  if (row.isWaiting === true || isHeld(database, row)) return false;
  const leased = isLeased(database, row, now);
  if (row.status === ExecutionRecordStatus.Paused) return leased === true;
  if (row.status !== ExecutionRecordStatus.Running) return false;
  if (leased === true || (leased === undefined && areLeasesElsewhere)) return true;
  return (row.claimedAt?.getTime() ?? 0) + EXECUTION_LEASE > now;
}

/** How many rows of each tenant are at work in the root queue and the child queue together: read once per claim, never a counter. */
export function activeRowsIn(
  database: InMemoryDatabase,
  now: Date,
  { areLeasesElsewhere = false }: Pick<QueueClaimFairness, "areLeasesElsewhere"> = {},
): ReadonlyMap<string, number> {
  const active = new Map<string, number>();
  const at = { now: now.getTime(), areLeasesElsewhere };
  for (const queue of [database.rootQueue, database.childQueue])
    for (const row of queue.values())
      if (isAtWork(database, row, at))
        active.set(row.tenantId, (active.get(row.tenantId) ?? 0) + 1);
  return active;
}

/** A queued row as the sum of the waiting tenants' shares reads it: the first of each tenant in the queue's own order gives its weight. */
interface WaitingRow {
  readonly tenantId: string;
  readonly tenantWeight?: number | undefined;
  readonly queuedAt: Date;
  readonly executionId: string;
  readonly depth?: number;
}

const baseOrder = (left: WaitingRow, right: WaitingRow): number =>
  (right.depth ?? 0) - (left.depth ?? 0) ||
  left.queuedAt.getTime() - right.queuedAt.getTime() ||
  compareText(left.executionId, right.executionId);

/** `W`: the shares of the tenants with a row queued in `queue`, one each — also those the claim passes over (a cap, another build's row). */
export function waitingShares(
  queue: Iterable<
    WaitingRow & { readonly status: ExecutionRecordStatus; readonly erased?: boolean | undefined }
  >,
  strategy: QueueClaimFairness["strategy"],
): number {
  const firsts = new Map<string, WaitingRow>();
  for (const row of queue) {
    if (row.status !== ExecutionRecordStatus.Queued || row.erased === true) continue;
    const first = firsts.get(row.tenantId);
    if (first === undefined || baseOrder(row, first) < 0) firsts.set(row.tenantId, row);
  }
  let sum = 0;
  for (const { tenantWeight } of firsts.values()) sum += shareOf(strategy, tenantWeight);
  return sum;
}

/** What a fair claim at `now` reads of the database. */
function fairViewOf(database: InMemoryDatabase, fairness: QueueClaimFairness, now: Date): FairView {
  const active = activeRowsIn(database, now, fairness);
  return {
    fairness,
    systemTime: database.queueSystemTime.now,
    stateOf: (tenantId) => database.tenantQueueState.get(tenantId),
    activeOf: (tenantId) => active.get(tenantId) ?? 0,
  };
}

/** Whether a row of `queued` belongs to a tenant with room under `fairness`: what a look yields to, or finds held back by a cap. */
export function anyUnderCap(
  database: InMemoryDatabase,
  queued: Iterable<{ readonly tenantId: string }>,
  claim: { readonly fairness: QueueClaimFairness; readonly now: Date },
): boolean {
  const view = fairViewOf(database, claim.fairness, claim.now);
  for (const { tenantId } of queued) if (mayClaimFairly(view, tenantId)) return true;
  return false;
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
 * The row of `queued` — in the base order — a claim takes, with what its tenant was charged for it (`fairCharge`, given back when the
 * claim is): the first of them without a `fairness`, the one the strategy serves (and the cap and the exclusion allow) with one.
 * `undefined` when none may be claimed.
 */
export function fairlyClaimed<
  T extends { readonly tenantId: string; readonly tenantWeight?: number | undefined },
>(
  database: InMemoryDatabase,
  queued: readonly T[],
  depthOf: (row: T) => number,
  claim: {
    readonly fairness: QueueClaimFairness | undefined;
    readonly now: Date;
    /** Every row of the queue claimed from. */
    readonly queue: Parameters<typeof waitingShares>[0];
  },
): (T & { readonly fairCharge?: number | undefined }) | undefined {
  const { fairness, now, queue } = claim;
  if (fairness === undefined) return queued[0];
  const view = fairViewOf(database, fairness, now);
  const first = fairlyFirst(queued, depthOf, view);
  if (first === undefined || !keepsVirtualTime(fairness)) return first;
  const fairCharge = chargeOf(fairness.strategy, first.tenantWeight);
  const state = view.stateOf(first.tenantId);
  database.queueSystemTime.now = advancedTime(
    view.systemTime,
    virtualStartOf(state, view.systemTime),
    waitingShares(queue, fairness.strategy),
  );
  database.tenantQueueState.set(
    first.tenantId,
    chargedState(state, view.systemTime, fairCharge, now),
  );
  return { ...first, fairCharge };
}

/** The rows of `queued` — in the base order, the deepest first — that may run now, in their turns, at most `limit`: a read. */
export function fairlyListed<
  T extends { readonly tenantId: string; readonly tenantWeight?: number | undefined },
>(
  database: InMemoryDatabase,
  queued: readonly T[],
  depthOf: (row: T) => number,
  read: { readonly fairness: QueueClaimFairness; readonly now: Date; readonly limit: number },
): T[] {
  return fairlyRanked(queued, depthOf, fairViewOf(database, read.fairness, read.now), read.limit);
}

/** A claim put back in the queue: its tenant gets back what it was charged, so a claim that ran nothing costs no turn. */
export function givenBackIn(
  database: InMemoryDatabase,
  row: { readonly tenantId: string; readonly fairCharge?: number | undefined },
): void {
  const state = database.tenantQueueState.get(row.tenantId);
  if (state === undefined || row.fairCharge === undefined) return;
  database.tenantQueueState.set(row.tenantId, {
    ...state,
    virtualTime: state.virtualTime - row.fairCharge,
  });
}

/**
 * The states that say nothing any more, removed: untouched since `cutoff` and not ahead of the system's virtual time, where a tenant
 * without a state starts too.
 */
export function prunedTenantStates(database: InMemoryDatabase, cutoff: Date): void {
  for (const [tenantId, state] of [...database.tenantQueueState])
    if (
      state.updatedAt.getTime() < cutoff.getTime() &&
      state.virtualTime <= database.queueSystemTime.now
    )
      database.tenantQueueState.delete(tenantId);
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
