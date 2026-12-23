import { QueueBalancingStrategy } from "../models/policies/rate-limit-policy.js";

/**
 * How a claim of the durable queues shares what waits between tenants (#1616): the order the three strategies give, the virtual
 * time a tenant is charged, and the cap on what one tenant runs at once. Pure, and the same in every store: the in-memory queues
 * call it, the SQL stores write the same order and the same formula, and one contract suite holds them all to it.
 */

/** What a claim is asked to keep to, over the order of 0.1.3 (omitted: that order, no cap). */
export interface QueueClaimFairness {
  /** Which waiting tenant a free slot goes to. `Fifo`: the order of 0.1.3, and no virtual time is kept. */
  readonly strategy: QueueBalancingStrategy;
  /** Most `Running` rows one tenant may have in this store's queues (roots and children together); omitted: no cap. */
  readonly maxConcurrentPerTenant?: number | undefined;
  /** The tenants this instance runs at their `maxConcurrentPerTenantOnInstance`: their rows are not claimed by this call. */
  readonly excludeTenantIds?: readonly string[] | undefined;
}

/** What a store keeps of one tenant for the fair claim: its virtual time and how many claims it made. */
export interface TenantQueueState {
  /** The virtual time of the tenant's next claim; a stale value counts as the clock (`virtualStartOf`). */
  readonly virtualTime: number;
  readonly claimedTotal: number;
  readonly updatedAt: Date;
}

/** The virtual time one claim of weight 1 costs: a second of the clock, so a tenant that comes back late is level with the others. */
export const VIRTUAL_TIME_STEP = 1000;

/** The weight a claim is charged by: only `TenantWeighted` reads the row's own, the others charge one. */
export const chargedWeightOf = (
  strategy: QueueBalancingStrategy,
  weight: number | undefined,
): number => (strategy === QueueBalancingStrategy.TenantWeighted ? Math.max(weight ?? 1, 1) : 1);

/** Whether a strategy keeps a virtual time: `Fifo` is the order of 0.1.3 and writes nothing. */
export const keepsVirtualTime = (fairness: QueueClaimFairness | undefined): boolean =>
  fairness !== undefined && fairness.strategy !== QueueBalancingStrategy.Fifo;

/** Where a tenant stands for the order: its virtual time, never before `now` (an idle tenant has no credit). */
export const virtualStartOf = (state: TenantQueueState | undefined, now: number): number =>
  Math.max(state?.virtualTime ?? 0, now);

/** The state after a claim of weight `weight` at `now`: `GREATEST(virtual_time, now) + 1000 / weight`. */
export const chargedState = (
  state: TenantQueueState | undefined,
  now: Date,
  weight: number,
): TenantQueueState => ({
  virtualTime: virtualStartOf(state, now.getTime()) + VIRTUAL_TIME_STEP / weight,
  claimedTotal: (state?.claimedTotal ?? 0) + 1,
  updatedAt: now,
});

/** What the in-memory claim reads of a store: the clock, each tenant's state and how many rows it has running. */
export interface FairView {
  readonly fairness: QueueClaimFairness;
  readonly now: number;
  readonly stateOf: (tenantId: string) => TenantQueueState | undefined;
  readonly runningOf: (tenantId: string) => number;
}

/**
 * The depth from which a claim is never held by `maxConcurrentPerTenant` (#1616, spec question 3): a child of a running root
 * counts toward the cap but is not stopped by it — the root that waits for it holds a place, so a cap its roots fill would
 * keep their children, and with them the roots, from ever finishing.
 */
export const FIRST_UNCAPPED_DEPTH = 2;

/** Whether a row of `tenantId` and `depth` may be claimed: its tenant is not excluded, and a root has room under the cap. */
export function mayClaimFairly(view: FairView, tenantId: string, depth: number): boolean {
  const { excludeTenantIds, maxConcurrentPerTenant } = view.fairness;
  if (excludeTenantIds?.includes(tenantId) === true) return false;
  return (
    maxConcurrentPerTenant === undefined ||
    depth >= FIRST_UNCAPPED_DEPTH ||
    view.runningOf(tenantId) < maxConcurrentPerTenant
  );
}

/** The order the strategies give two rows of the same depth: negative when `a` goes first, 0 when the base order decides. */
function strategyOrder(view: FairView, a: string, b: string): number {
  if (view.fairness.strategy === QueueBalancingStrategy.Fifo) return 0;
  const start = (tenantId: string): number => virtualStartOf(view.stateOf(tenantId), view.now);
  if (view.fairness.strategy === QueueBalancingStrategy.TenantLeastInFlight) {
    const fewer = view.runningOf(a) - view.runningOf(b);
    if (fewer !== 0) return fewer;
  }
  return start(a) - start(b);
}

/**
 * The row `candidates` — already in the order of 0.1.3 and within what the claiming build may take — gives the claim: the
 * deepest first (a parent waiting on remote children is never starved by a shallower root), then the tenant the strategy
 * serves, then the order of 0.1.3. `undefined` when no row may be claimed (every tenant at its cap or excluded).
 */
export function fairlyFirst<T extends { readonly tenantId: string }>(
  candidates: readonly T[],
  depthOf: (row: T) => number,
  view: FairView,
): T | undefined {
  let best: T | undefined;
  for (const row of candidates) {
    if (!mayClaimFairly(view, row.tenantId, depthOf(row))) continue;
    if (best === undefined) {
      best = row;
      continue;
    }
    // equal on every key keeps `best`: the earlier row of the base order
    const deeper = depthOf(best) - depthOf(row);
    if (deeper < 0 || (deeper === 0 && strategyOrder(view, row.tenantId, best.tenantId) < 0))
      best = row;
  }
  return best;
}
