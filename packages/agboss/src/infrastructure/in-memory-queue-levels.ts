import { ErasureKind, type ErasureScope } from "./execution-erasure.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import {
  REBASE_FROM,
  ROOT_LEVEL,
  advancedTime,
  chargeOf,
  chargedState,
  isLiveRow,
  rebasedTime,
  virtualStartOf,
  type QueueClaimFairness,
  type QueueKind,
  type QueueLevel,
  type QueueLevelState,
  type TenantQueueState,
} from "./tenant-fairness.js";

/**
 * What each level of the in-memory queues keeps for the fair claim (#1616), `InMemoryDatabase.queueLevels`: its virtual time and its
 * tenants', charged by a claim, given back with it, erased with the tenant and pruned by the retention. Synchronous, so atomic.
 */

/** A row's level: a root has no depth of its own. */
export const levelOfRow = (queue: QueueKind, row: { readonly depth?: number }): QueueLevel => ({
  queue,
  depth: row.depth ?? ROOT_LEVEL.depth,
});

/** The name of a level's state in `InMemoryDatabase.queueLevels`. */
export const levelKeyOf = ({ queue, depth }: QueueLevel): string => `${queue}:${String(depth)}`;

/** Where the tenant's next claim at the level starts. */
export function startIn(database: InMemoryDatabase, level: QueueLevel, tenantId: string): number {
  const state = database.queueLevels.get(levelKeyOf(level));
  return virtualStartOf(state?.tenants.get(tenantId), state?.systemTime ?? 0);
}

/** The level as a claim charges it: its times small again once `V` is `REBASE_FROM`. */
function rebasedLevel(level: QueueLevelState | undefined): {
  readonly systemTime: number;
  readonly tenants: Map<string, TenantQueueState>;
} {
  if (level === undefined) return { systemTime: 0, tenants: new Map<string, TenantQueueState>() };
  const { systemTime, tenants } = level;
  if (systemTime < REBASE_FROM) return level;
  for (const [tenantId, state] of tenants)
    tenants.set(tenantId, { ...state, virtualTime: rebasedTime(state.virtualTime, systemTime) });
  return { systemTime: 0, tenants };
}

/** The claimed row's tenant charged for it, and the level's virtual time moved on; what it was charged. */
export function chargedIn(
  database: InMemoryDatabase,
  row: { readonly tenantId: string; readonly tenantWeight?: number | undefined },
  level: QueueLevel,
  claim: { readonly fairness: QueueClaimFairness; readonly now: Date; readonly waiting: number },
): number {
  const { fairness, now, waiting } = claim;
  const key = levelKeyOf(level);
  const { systemTime, tenants } = rebasedLevel(database.queueLevels.get(key));
  const state = tenants.get(row.tenantId);
  const charge = chargeOf(fairness.strategy, row.tenantWeight);
  tenants.set(row.tenantId, chargedState(state, systemTime, charge, now));
  const start = virtualStartOf(state, systemTime);
  database.queueLevels.set(key, {
    systemTime: advancedTime(systemTime, start, waiting),
    updatedAt: now,
    tenants,
  });
  return charge;
}

/** A claim put back in `queue`: its tenant gets back what it was charged, so a claim that ran nothing costs no turn. */
export function givenBackIn(
  database: InMemoryDatabase,
  queue: QueueKind,
  row: {
    readonly tenantId: string;
    readonly depth?: number;
    readonly fairCharge?: number | undefined;
  },
): void {
  const tenants = database.queueLevels.get(levelKeyOf(levelOfRow(queue, row)))?.tenants;
  const state = tenants?.get(row.tenantId);
  if (state === undefined || row.fairCharge === undefined) return;
  // Stryker disable next-line OptionalChaining: equivalent: state !== undefined implies tenants !== undefined
  tenants?.set(row.tenantId, { ...state, virtualTime: state.virtualTime - row.fairCharge });
}

/** Whether a live row waits at the level of `key`: a shadow (#1665) waits at none. */
const isAnyQueuedAt = (database: InMemoryDatabase, key: string): boolean =>
  [...database.rootQueue.values()].some(
    (row) =>
      row.status === ExecutionRecordStatus.Queued &&
      row.erased !== true &&
      isLiveRow(row) &&
      key === levelKeyOf(ROOT_LEVEL),
  ) ||
  [...database.childQueue.values()].some(
    (row) =>
      row.status === ExecutionRecordStatus.Queued && key === levelKeyOf(levelOfRow("child", row)),
  );

/** The tenants of a level whose state says nothing any more: untouched since `cutoff` and not ahead of `V`, where one without a state starts too. */
function prunedTenants({ tenants, systemTime }: QueueLevelState, cutoff: Date): void {
  for (const [tenantId, state] of [...tenants])
    if (state.updatedAt.getTime() < cutoff.getTime() && state.virtualTime <= systemTime)
      tenants.delete(tenantId);
}

/**
 * What the levels keep and no claim needs, removed: a whole level nobody claimed from since `cutoff` and nothing waits at — no tenant is
 * owed a turn there, and all start level again —, and of the others the tenants that say nothing any more.
 */
export function prunedLevels(database: InMemoryDatabase, cutoff: Date): void {
  for (const [key, level] of [...database.queueLevels])
    if (level.updatedAt.getTime() < cutoff.getTime() && !isAnyQueuedAt(database, key))
      database.queueLevels.delete(key);
    else prunedTenants(level, cutoff);
}

/**
 * The tenant's virtual times under an erasure (#1616, `tenant_queue_state` of the data maps): of a tenant and a level, so a
 * tenant's erasure deletes it and an owner's or a thread's does not reach it. Both queues' executors run it; the second finds none.
 */
export function erasedTenantQueueState(
  database: InMemoryDatabase,
  scope: ErasureScope,
): { readonly erased: Record<string, number>; readonly notSelected: string[] } {
  if (scope.kind !== ErasureKind.Tenant) return { erased: {}, notSelected: ["tenant_queue_state"] };
  let erased = 0;
  for (const { tenants } of database.queueLevels.values())
    if (tenants.delete(scope.tenantId)) erased += 1;
  return { erased: { tenant_queue_state: erased }, notSelected: [] };
}
