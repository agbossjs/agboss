import type { ChildClaimEligibility } from "./child-claim.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";
import type {
  ChildExecutionEnd,
  ChildExecutionQueueCounts,
  ChildExecutionQueueWatch,
  OpenChild,
  OpenChildPage,
  WithdrawalLease,
} from "./child-queue-results.js";
import type {
  ActiveTenantsPage,
  ChildDemandByRootPage,
  ChildDemandCounts,
  DemandQuery,
} from "./wake-demand.js";

export type {
  ChildExecutionEnd,
  ChildExecutionQueueCounts,
  ChildExecutionQueueWatch,
  OpenChild,
  OpenChildPage,
  WithdrawalLease,
};
export type { QueueClaimFairness, QueuedChildExecution };
import type { QueuedChildExecution } from "./queued-child-execution.js";

/**
 * Infrastructure (#333 PR 2, ADR-0022): the queue of child executions launched with
 * a queued `placement`. The parent's node saves its child here and waits; any
 * instance of the application with a free step slot (#332) claims the first queued child —
 * atomically, so of two instances exactly one gets it — runs it on its own checkpoint thread and
 * completes the row; the parent's tree then goes on. Keyed by `(tenantId, executionId)`; a tree's
 * rows are removed when its root ends. Listed only in `@Application({ providers })`; the built-in
 * default is in memory (one instance claims its own children — `[application.in-memory-child-queue]`).
 * Your own `extends ChildExecutionQueueRepository`; time comes from the framework's clock.
 */
export abstract class ChildExecutionQueueRepository {
  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip, never a scan.
   */
  abstract ping(): Promise<void>;
  /**
   * Saves a `Queued` child unless its id is already queued; `true` when this call saved it. A claim it queues again gives its tenant
   * back what a fair claim charged for it (#1616).
   */
  abstract saveIfAbsent(child: QueuedChildExecution): Promise<boolean>;
  /** The child by its tenant and id; `undefined` when it is not (or no longer) queued. */
  abstract findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined>;
  /**
   * Claims the first `Queued` child — the deepest first, then the longest waiting — for this
   * instance: `Running`, with its `instanceId` and `claimedAt`. Atomic: a child is claimed once.
   * Skips a row whose `excludeInstanceId` is this instance (`OtherWorker`, #1286) and a row whose
   * `placement` is `IsolatedWorker` (its own process claims it, #1286b). With `eligibility` (#1465) it skips every
   * row the claiming build may not continue — in the same atomic step, so of two builds the one that may takes it. With
   * `fairness` (#1616) the deepest still goes first, then the tenant its strategy serves, then the longest waiting, then by id; a
   * row whose tenant is at `maxConcurrentPerTenant` (its roots and children at work, counted together: `markWaitingForChildren`) or in
   * `excludeTenantIds` is skipped, in the same atomic step: a row the build or the cap skips never charges its tenant, and two
   * claims at once never take a tenant over its cap. A store that does so declares `static readonly claimsFairly = true`.
   */
  abstract claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined>;
  /**
   * Whether `claimFirstByStatusQueuedOrderByDepthDesc` with the same arguments would claim a child now, for this instance: the same
   * `excludeInstanceId`, `placement`, `eligibility` and `fairness` filters, of one and the same row. A read: nothing is claimed and no
   * tenant is charged, and the order does not matter. A root is claimed only while there is none (#1609), so a `true` for a row the
   * claim skips stops the roots of every tenant, and a `false` for one it takes lets a root go before the child of a waiting parent.
   */
  abstract hasClaimable(
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<boolean>;
  /**
   * The `Queued` children with `placement` `IsolatedWorker`, the deepest first, then the longest
   * waiting, at most `limit` (#1286b): what an instance's supervisor forks a process for. A read —
   * nothing is claimed. With `fairness` (#1616) only those that may run now — no more of a tenant than it has places under
   * `maxConcurrentPerTenant`, none of `excludeTenantIds` — and, of one depth, in the order of their tenants' turns.
   */
  abstract findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<readonly QueuedChildExecution[]>;
  /**
   * The targeted claim of an `IsolatedWorker` child (#1286b): claims that one child for this instance
   * — `Running`, with its `instanceId` and `claimedAt` — when it is `Queued` and its `placement` is
   * `IsolatedWorker`; `undefined` otherwise. Atomic like the general claim: of two forks of one child
   * exactly one gets it. With `eligibility` (#1465) a child the claiming build may not continue is not claimed. With `fairness`
   * (#1616) neither is a child whose tenant is at its cap or excluded, and a claim is charged to the tenant as the general one is.
   */
  abstract claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined>;
  /**
   * Ends a child this instance claimed (`Running`, its `instanceId`); `false` when it is not this
   * instance's running child (its tree ended and its rows were removed).
   */
  abstract completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean>;
  /**
   * Withdraws a child that is still `Queued`: removes its row, atomically — a claim and a
   * withdrawal of one row never both win (#1286a). `true` when this call removed it; `false` when it
   * is not `Queued` (an instance claimed it, or it ended or was removed): its parent then waits for
   * it as for any claimed child. Called when an `OtherWorker` child waited past `childClaimTimeout`,
   * so a worker that comes later never runs a child its parent gave up on.
   * With `lease` (#1897), the parent's: unless its row is held at exactly that token and not expired (a yielded lease is held; no row
   * refuses too), rejects with `ExecutionError.Fenced` (`fencedRefusalOf`) whatever the child's row says, and changes nothing. In the
   * withdrawal's own transaction, the lease row locked before the child's: a check before it lets a parent that froze in between
   * withdraw the child of the instance that took its tree over. Given only when the store and the lease store declare one `backend`.
   */
  abstract withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
    lease?: WithdrawalLease,
  ): Promise<boolean>;
  /**
   * Every child of a tree the store still has a row of, in any status and any order (#1850): what a tree that ends waits
   * for before it undoes. Read where the claims and the completions are written, never a replica behind them.
   */
  abstract findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly QueuedChildExecution[]>;
  /**
   * Puts a claimed child back in the queue as of `queuedAt` — one conditional update of the row that is still `Running` with
   * this `claimedAt`, its run, placement and build kept (#1892). `false`, and nothing written, for any other row and for none:
   * never an insert or an upsert, so a child whose tree ended and whose row was removed — before the call or during it — does
   * not come back. `claimedAt` is the time as this store returned it, compared to the millisecond: a store that keeps finer
   * times must still match its own answer. Of two instances that put one claim back at once exactly one gets `true`.
   * A child of a tree that `saveIfAbsent` refuses (its fence row has `erased_at`, or it was collected) stays as it is too:
   * `false`, checked in the transaction of the update, never `ExecutionError.Erased`. A store that claims fairly gives the
   * tenant back what the claim was charged in that same transaction, and clears the charge and the wait for children (#1616);
   * the token of the last such mark stays, as after `saveIfAbsent`.
   */
  abstract requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    queuedAt: Date,
  ): Promise<boolean>;
  /**
   * The `Queued` and `Running` children of every tenant and tree, at most `limit`, after the cursor `after` of the page before
   * (#1892): what the recovery sweep finds a child of an ended tree by. A read of the ids alone: a child's run is neither read
   * nor decoded, so a row this instance cannot open stops no page. The order is by tenant, then id, stable and total. The
   * cursor is the store's own, opaque to its caller; it goes on when the row it was built from is gone. A child that stays
   * open for the whole pass is seen exactly once; one queued or removed between two pages may be seen or not. No
   * `nextCursor` on the last page, also when exactly `limit` children were left.
   */
  abstract findOpen(limit: number, after?: string): Promise<OpenChildPage>;
  /** Removes every queued child of a tree (its root ended). */
  abstract deleteAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<void>;
  /**
   * How many children are `Queued` and `Running` over every tenant and tree, and when the
   * longest-waiting queued one was queued (#485) — one round trip (an aggregate, never a read per
   * tree); every instance reads the same.
   */
  abstract countByStatus(): Promise<ChildExecutionQueueCounts>;
  /**
   * The children a worker is needed for (#786): the `queued` ones a claim would take and the `running` ones whose lease ran
   * out under a root that is `running` — with `buildId`, those that build launched. Children of a held, externally paused
   * (with no cancel or stop) or erased tree are left out. Read beside the tree's record, marks and lease row, on the same
   * backend. Optional until every store has it: `app.readClusterDemand()` refuses a store without it.
   */
  countDemand?(query?: DemandQuery): Promise<ChildDemandCounts>;
  /**
   * Per-root open child demand, paged deterministically by `(tenantId, rootExecutionId)` (#786). No `KEYS`/`SCAN`.
   * Used by `clusterDemandOf` when `countDemand` is absent or when root and child queues are on different backends.
   * Returns only roots with `queued > 0` or non-empty `runningExecutionIds`. Queued children omit those wake-refused
   * for `query`. For `runningExecutionIds`, a queue that sees leases omits those known to be live (non-mirrored),
   * while one that does not returns all running children; capped at `page.maxRunningIds` per page (`isTruncated: true`).
   */
  listDemandByRoot?(
    query: Pick<DemandQuery, "buildId" | "primaryBuildId">,
    page: {
      readonly limit: number;
      readonly after?: string | undefined;
      readonly maxRunningIds?: number | undefined;
    },
  ): Promise<ChildDemandByRootPage>;
  /**
   * Wakes this instance's claimer soon after a child is queued by any instance, in any process
   * (#777) — PostgreSQL's `LISTEN` / `NOTIFY`, a MongoDB change stream. `onQueued` is a hint: it
   * names no child, the claimer still claims, and a wake-up lost (a dropped connection, a
   * notification never delivered) costs at most one sweep (every 30 s), which claims every queued
   * child anyway. A watch is idle while nothing is queued, and once its connection is back it calls
   * `onQueued` once (a child may have been queued meanwhile). Called once per instance when it
   * starts (again at the next sweep if it rejects). Optional: a store without it is never woken —
   * a child queued in this process wakes the claimer at once, any other at the sweep.
   */
  watchQueued?(onQueued: () => void): Promise<ChildExecutionQueueWatch>;
  /**
   * How many tenants have a `Queued` or `Running` row in this store's queues, roots and children together (#1616): what
   * `agboss.cluster.queue.tenants_active` reports — a number, never a tenant. Optional: a store without it reports none.
   */
  countActiveTenants?(): Promise<number>;
  /**
   * Non-zero counts of currently-at-work, non-waiting rows with live leases in this queue, keyed by tenant id (#1616).
   * Required on both queues when root and child queues are on different backends and `maxConcurrentPerTenant` or `TenantLeastInFlight` is enabled.
   * When `options.areLeasesElsewhere` is `true`, a running row with no local lease row counts as active until it ends.
   */
  activeCountsByTenant?(options?: {
    readonly areLeasesElsewhere?: boolean | undefined;
  }): Promise<ReadonlyMap<string, number>>;
  /**
   * Distinct tenants with a `Queued` or `Running` row in this queue, sorted by `tenantId`, paged by cursor (#1616). No `KEYS`/`SCAN`.
   * Used to compute the exact bounded union across split backends for `agboss.cluster.queue.tenants_active`.
   */
  listActiveTenants?(page: {
    readonly limit: number;
    readonly after?: string | undefined;
  }): Promise<ActiveTenantsPage>;
  /**
   * Marks a claimed child as waiting for its own remote children, or at work again (#1616); `false` when it is not this store's `Running`
   * or `Paused` child. A waiting row takes no place under `maxConcurrentPerTenant`, so a tenant whose parents fill its cap can still
   * run their children. Never refused: a parent that goes on may take its tenant over the cap. A store with `watchQueued` wakes the
   * claimers when a row starts to wait: the place it leaves is its child's. Needed by a store that `claimsFairly`.
   *
   * `leaseToken`: as for a root (`RootExecutionQueueRepository.markWaitingForChildren`) — a call under a lease the run has moved on from
   * changes nothing and answers `false`.
   */
  markWaitingForChildren?(
    tenantId: string,
    executionId: string,
    isWaiting: boolean,
    leaseToken: number,
  ): Promise<boolean>;
  /**
   * Whether a `Queued` child of any placement and any build waits whose tenant has room under `fairness` (#1616): a read, nothing is
   * claimed. It tells a look that a cap holds every row from one whose rows are another worker's. Needed by a store that `claimsFairly`.
   */
  hasQueuedUnderCap?(fairness: QueueClaimFairness): Promise<boolean>;
}
