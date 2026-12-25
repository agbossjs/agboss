import { MAX_TENANT_WEIGHT } from "../flow/context/tenant-context.js";
import { QueueBalancingStrategy } from "../models/policies/rate-limit-policy.js";

/**
 * How a claim of the durable queues shares what waits between tenants (#1616): the order the three strategies give, the virtual
 * time a tenant is charged, and the cap on what one tenant runs at once. Pure, and the same in every store: the in-memory queues
 * call it, the SQL stores write the same order and the same formula, and one contract suite holds them all to it.
 *
 * The order is start-time fair queueing, and each level (`QueueLevel`) is a queue of its own in it. A level keeps one system virtual
 * time `V`, 0 at first. A tenant's next claim there starts at `max(its virtualTime, V)`, the least start goes first, and the claim moves
 * the tenant's `virtualTime` to its start plus the charge, and `V` to `max(start, V + 1 000 000 / W)`, `W` the weights of the tenants that
 * wait at the level: `V` moves with every claim of the level, so tenants that keep arriving cannot hold it still and starve one that waits;
 * and with no claim of another, which would lift it past a tenant just charged and leave the oldest backlog first. No clock is read: neither how far apart the claims
 * are nor a worker's skewed clock moves the order, a tenant that was idle has no credit, and one that used slots nobody else
 * wanted owes nothing.
 *
 * The bound (ADR-0045), for the claims of one level among tenants with room: while a tenant of weight `w` waits, the sum of
 * `w / W` over those claims stays within `N + 1` and two claims' shares (and the rounding of `V`'s steps), `N` the tenants whose rows were older when it began to wait.
 */

/** Which of the two durable queues, as the stores name it beside a level's state. */
export type QueueKind = "child" | "root";

/** A level of the queues: the root queue (depth 1), or one depth of the child queue. A claim serves one, and only its shares move. */
export interface QueueLevel {
  readonly queue: QueueKind;
  readonly depth: number;
}

/** The one level of the root queue. */
export const ROOT_LEVEL: QueueLevel = { queue: "root", depth: 1 };

/** What a claim is asked to keep to, over the order of 0.1.3 (omitted: that order, no cap). */
export interface QueueClaimFairness {
  /** Which waiting tenant a free slot goes to. `Fifo`: the order of 0.1.3, and no virtual time is kept. */
  readonly strategy: QueueBalancingStrategy;
  /**
   * Most executions one tenant may have at work in this store's queues, roots and children together; omitted: no cap. A row that
   * waits for its remote children, whose lease ran out or whose tree is held is not at work (`claimsFairly`).
   */
  readonly maxConcurrentPerTenant?: number | undefined;
  /** The tenants this instance runs at their `maxConcurrentPerTenantOnInstance`: their rows are not claimed by this call. */
  readonly excludeTenantIds?: readonly string[] | undefined;
  /**
   * The leases are kept in another database than this queue and not mirrored into it: no lease row will say that a claimed row's worker
   * died, so such a row counts until it ends or the recovery puts it back. Omitted: a claimed row with no live lease 30 s after its
   * claim is a dead worker's and takes no place.
   */
  readonly areLeasesElsewhere?: boolean | undefined;
  /**
   * Active non-waiting row counts per tenant from the other queue when root and child queues are on different backends (#1616).
   * Added to this store's own count inside the atomic claim, `hasQueuedUnderCap`, and `TenantLeastInFlight` ordering.
   */
  readonly externalActiveByTenant?: ReadonlyMap<string, number> | undefined;
}

/**
 * Whether a claim counts the rows at work: with a cap over the cluster, and for `TenantLeastInFlight`. Only then does a queue need to know
 * which runs merely wait for their children (`markWaitingForChildren`): an application without either writes no mark.
 */
export const countsRowsAtWork = (
  strategy: QueueBalancingStrategy,
  maxConcurrentPerTenant: number | undefined,
): boolean =>
  maxConcurrentPerTenant !== undefined || strategy === QueueBalancingStrategy.TenantLeastInFlight;

/**
 * Whether a queue's row is live work: a shadow execution (`isShadowDryRun`, #1665) is mirrored work, outside all of this. Only a root is
 * one: the children of a dry run stay in its process and are never queued.
 * It is claimed when no live row can be, the longest waiting first, charges no tenant, moves no level's virtual time and no tenant's, adds no waiting share,
 * takes no place under a cap and waits for none; the experiment's `maxConcurrentShadows` bounds it instead.
 */
export const isLiveRow = (row: {
  readonly tenantId: string;
  readonly isShadowDryRun?: boolean | undefined;
}): boolean => row.isShadowDryRun !== true;

/** What a store keeps of one tenant at one level for the fair claim. */
export interface TenantQueueState {
  /** Where the tenant's next claim starts, unless `V` is past it. */
  readonly virtualTime: number;
  readonly claimedTotal: number;
  readonly updatedAt: Date;
}

/** What a store keeps of one level: its `V`, when it was last claimed from, and its tenants. */
export interface QueueLevelState {
  readonly systemTime: number;
  readonly updatedAt: Date;
  readonly tenants: Map<string, TenantQueueState>;
}

/** The virtual time one claim of weight 1 costs: a whole number large enough that a third or a seventh of it is exact enough. */
export const CLAIM_CHARGE = 1_000_000;

/**
 * From this `V` on a claim first takes `V` off every virtual time of its level (`rebasedTime`), which leaves the order as it is: a
 * whole number is exact in JavaScript below 2^53 alone, and one tenant alone at a level gets there after nine billion claims.
 */
export const REBASE_FROM = 2 ** 52;

/** A tenant's virtual time once `systemTime` was taken off its level; one behind `V` starts at `V` before and after. */
export const rebasedTime = (virtualTime: number, systemTime: number): number =>
  Math.max(0, virtualTime - systemTime);

/** What a claim costs its tenant: only `TenantWeighted` reads the row's weight, the others charge the whole. */
export const chargeOf = (strategy: QueueBalancingStrategy, weight: number | undefined): number =>
  strategy === QueueBalancingStrategy.TenantWeighted
    ? Math.round(CLAIM_CHARGE / Math.min(Math.max(weight ?? 1, 1), MAX_TENANT_WEIGHT))
    : CLAIM_CHARGE;

/** Whether a strategy keeps a virtual time: `Fifo` is the order of 0.1.3 and writes nothing. */
export const keepsVirtualTime = (fairness: QueueClaimFairness | undefined): boolean =>
  fairness !== undefined && fairness.strategy !== QueueBalancingStrategy.Fifo;

/** Where a tenant's next claim starts: its own virtual time, never before the system's (`V`). */
export const virtualStartOf = (state: TenantQueueState | undefined, systemTime: number): number =>
  Math.max(state?.virtualTime ?? 0, systemTime);

/** What a waiting tenant adds to `W`: the weight of its first queued row for `TenantWeighted`, 1 for the others. */
export const shareOf = (strategy: QueueBalancingStrategy, weight: number | undefined): number =>
  strategy === QueueBalancingStrategy.TenantWeighted
    ? Math.min(Math.max(weight ?? 1, 1), MAX_TENANT_WEIGHT)
    : 1;

/**
 * `V` after a claim that started at `start` while the waiting tenants' shares added up to `waiting`, the claimed one's included.
 * To the nearest whole number, at least 1: rounded up, `V` would overtake the tenant a claim just charged beside one of weight 1, and that
 * one would wait for the whole of the other's older rows.
 */
export const advancedTime = (systemTime: number, start: number, waiting: number): number =>
  Math.max(start, systemTime + Math.max(1, Math.round(CLAIM_CHARGE / waiting)));

/** The tenant's state after a claim that costs `charge`, made at `now` (kept for the retention alone). */
export function chargedState(
  state: TenantQueueState | undefined,
  systemTime: number,
  charge: number,
  now: Date,
): TenantQueueState {
  const start = virtualStartOf(state, systemTime);
  return {
    virtualTime: start + charge,
    claimedTotal: (state?.claimedTotal ?? 0) + 1,
    updatedAt: now,
  };
}

/** What the in-memory claim reads of a store: where each tenant starts at a depth and how many rows it has at work anywhere. */
export interface FairView {
  readonly fairness: QueueClaimFairness;
  /** `virtualStartOf` the tenant's state at that depth of the queue claimed from. */
  readonly startOf: (tenantId: string, depth: number) => number;
  readonly activeOf: (tenantId: string) => number;
}

/**
 * Whether a row of `tenantId` may be claimed: the tenant is not excluded and has room under the cap. The same for a root and for a
 * child of any depth: a parent that waits for its children is not at work, so a cap its parents fill still lets their children run.
 */
export function mayClaimFairly(view: FairView, tenantId: string): boolean {
  const { excludeTenantIds, maxConcurrentPerTenant } = view.fairness;
  if (excludeTenantIds?.includes(tenantId) === true) return false;
  return maxConcurrentPerTenant === undefined || view.activeOf(tenantId) < maxConcurrentPerTenant;
}

/** The order the strategies give two tenants with a row at `depth`: negative when `a` goes first, 0 when the base order decides. */
function strategyOrder(view: FairView, depth: number, a: string, b: string): number {
  const { strategy } = view.fairness;
  if (strategy === QueueBalancingStrategy.Fifo) return 0;
  const fewer =
    strategy === QueueBalancingStrategy.TenantLeastInFlight
      ? view.activeOf(a) - view.activeOf(b)
      : 0;
  return fewer === 0 ? view.startOf(a, depth) - view.startOf(b, depth) : fewer;
}

/**
 * The row `candidates` — already in the base order (the longest waiting, then by id) and within what the claiming build may take —
 * gives the claim: the deepest first (a parent waiting on remote children is never starved by a shallower row), then the tenant
 * the strategy serves, then the base order. `undefined` when no row may be claimed (every tenant at its cap or excluded).
 */
export function fairlyFirst<T extends { readonly tenantId: string }>(
  candidates: readonly T[],
  depthOf: (row: T) => number,
  view: FairView,
): T | undefined {
  let best: T | undefined;
  for (const row of candidates) {
    if (!mayClaimFairly(view, row.tenantId)) continue;
    if (best === undefined) {
      best = row;
      continue;
    }
    // equal on every key keeps `best`: the earlier row of the base order
    const depth = depthOf(row);
    const deeper = depthOf(best) - depth;
    if (deeper < 0 || (deeper === 0 && strategyOrder(view, depth, row.tenantId, best.tenantId) < 0))
      best = row;
  }
  return best;
}

/**
 * The first `limit` of `candidates` (in the base order, the deepest first) that may run now, in the order claims one after another would
 * take them: each tenant's rows as many as it has places, over all depths, and each charged after its one before it at the same depth.
 * What an instance starts processes by.
 */
export function fairlyRanked<
  T extends { readonly tenantId: string; readonly tenantWeight?: number | undefined },
>(candidates: readonly T[], depthOf: (row: T) => number, view: FairView, limit: number): T[] {
  const { strategy, maxConcurrentPerTenant, excludeTenantIds } = view.fairness;
  const taken = new Map<string, number>();
  const starts = new Map<string, number>();
  const ranked: { readonly row: T; readonly active: number; readonly start: number }[] = [];
  for (const row of candidates) {
    const { tenantId } = row;
    const active = taken.get(tenantId) ?? view.activeOf(tenantId);
    if (excludeTenantIds?.includes(tenantId) === true) continue;
    if (maxConcurrentPerTenant !== undefined && active >= maxConcurrentPerTenant) continue;
    const level = `${String(depthOf(row))}:${tenantId}`;
    const start = starts.get(level) ?? view.startOf(tenantId, depthOf(row));
    ranked.push({ row, active, start });
    taken.set(tenantId, active + 1);
    starts.set(level, start + chargeOf(strategy, row.tenantWeight));
  }
  const isByTurn = strategy !== QueueBalancingStrategy.Fifo;
  const isByLoad = strategy === QueueBalancingStrategy.TenantLeastInFlight;
  // a stable sort: equal on every key keeps the base order
  ranked.sort(
    (a, b) =>
      depthOf(b.row) - depthOf(a.row) ||
      (isByLoad ? a.active - b.active : 0) ||
      (isByTurn ? a.start - b.start : 0),
  );
  return ranked.slice(0, limit).map(({ row }) => row);
}
