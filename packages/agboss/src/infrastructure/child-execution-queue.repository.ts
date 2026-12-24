import type { StoreDescriptor } from "./execution-lease.repository.js";
import { stepOf } from "./in-memory-step.js";
import { childQueueProbe, erasing } from "./in-memory-erase.js";
import { erasedChildQueue } from "./in-memory-erase-child-queue.js";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import { queueCountsOf } from "./child-queue-order.js";
import type { ChildClaimEligibility } from "./child-claim.js";
import { activeTenantsIn } from "./in-memory-tenant-queue.js";
import {
  claimedChildIn,
  claimedIsolatedIn,
  endedChildIn,
  hasChildUnderCap,
  listedIsolatedIn,
  savedChildIn,
} from "./in-memory-child-queue-ops.js";
import { isMarkedWaitingIn } from "./in-memory-waiting-rows.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";
import type {
  ChildExecutionEnd,
  ChildExecutionQueueCounts,
  ChildExecutionQueueWatch,
} from "./child-queue-results.js";

export type { ChildExecutionEnd, ChildExecutionQueueCounts, ChildExecutionQueueWatch };
export type { QueueClaimFairness, QueuedChildExecution };
import type { QueuedChildExecution } from "./queued-child-execution.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";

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
   */
  abstract withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean>;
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
   * Whether a `Queued` child of any placement waits that may run now under `fairness` (#1616), its tenant having room: a read,
   * nothing is claimed. A root is claimed only while there is none. Needed by a store that `claimsFairly`.
   */
  hasQueuedUnderCap?(fairness: QueueClaimFairness): Promise<boolean>;
}

/**
 * The built-in default: the queue in this instance's memory — every operation is one synchronous
 * step, so it is atomic. The instances of one test share it (`testWith(App, { instances: 2 })`).
 */
@Injectable({ deps: [RUNTIME_CLOCK, ApplicationContext, IN_MEMORY_DATABASE] })
export class InMemoryChildExecutionQueueRepository extends ChildExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = CHILD_EXECUTION_QUEUE_DATA_MAP;
  static readonly claimsFairly = true;
  static readonly store: StoreDescriptor = { backend: "in-memory" };

  constructor(
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly database: InMemoryDatabase,
  ) {
    super();
  }

  /** The same queue as another instance sees it: the virtual worker of an eval attempt (#884) claims through it. */
  asWorker(instanceId: string): InMemoryChildExecutionQueueRepository {
    const context = applicationContextAs(this.applicationContext, instanceId);
    return new InMemoryChildExecutionQueueRepository(this.clock, context, this.database);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
    return stepOf(() => savedChildIn(this.database, child));
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    return Promise.resolve(this.database.childQueue.get(treeKeyOf(tenantId, executionId)));
  }

  claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined> {
    const { instanceId } = this.applicationContext;
    const claim = { instanceId, eligibility, fairness, now: this.clock.now() };
    return stepOf(() => claimedChildIn(this.database, claim));
  }

  findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<readonly QueuedChildExecution[]> {
    const read = { eligibility, fairness, now: this.clock.now() };
    return stepOf(() => listedIsolatedIn(this.database, limit, read));
  }

  claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined> {
    const { instanceId } = this.applicationContext;
    const claim = { instanceId, eligibility, fairness, now: this.clock.now() };
    return stepOf(() => claimedIsolatedIn(this.database, treeKeyOf(tenantId, executionId), claim));
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean> {
    const { instanceId } = this.applicationContext;
    const ended = { ...end, instanceId, at: this.clock.now() };
    return stepOf(() => endedChildIn(this.database, treeKeyOf(tenantId, executionId), ended));
  }

  withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean> {
    const key = treeKeyOf(tenantId, executionId);
    if (this.database.childQueue.get(key)?.status !== ExecutionRecordStatus.Queued)
      return Promise.resolve(false);
    this.database.childQueue.delete(key);
    return Promise.resolve(true);
  }

  deleteAllByTenantIdAndRootExecutionId(tenantId: string, rootExecutionId: string): Promise<void> {
    for (const [key, child] of this.database.childQueue)
      if (child.tenantId === tenantId && child.rootExecutionId === rootExecutionId)
        this.database.childQueue.delete(key);
    return Promise.resolve();
  }

  countByStatus(): Promise<ChildExecutionQueueCounts> {
    return Promise.resolve(queueCountsOf(this.database.childQueue.values()));
  }

  override countActiveTenants(): Promise<number> {
    return Promise.resolve(activeTenantsIn(this.database));
  }

  override markWaitingForChildren(
    tenantId: string,
    executionId: string,
    isWaiting: boolean,
    leaseToken: number,
  ): Promise<boolean> {
    const mark = { key: treeKeyOf(tenantId, executionId), isWaiting, leaseToken };
    return stepOf(() => isMarkedWaitingIn(this.database, this.database.childQueue, mark));
  }

  override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
    return stepOf(() => hasChildUnderCap(this.database, { fairness, now: this.clock.now() }));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedChildQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = childQueueProbe(() => this.database);
}
