import type { StoreDescriptor } from "./execution-lease.repository.js";
import { stepOf } from "./in-memory-step.js";
import { childQueueProbe, erasing } from "./in-memory-erase.js";
import { erasedChildQueue } from "./in-memory-erase-child-queue.js";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import {
  ChildExecutionQueueRepository,
  type QueuedChildExecution,
} from "./child-execution-queue.repository.js";
import { queueCountsOf } from "./child-queue-order.js";
import type { ChildClaimEligibility } from "./child-claim.js";
import type {
  ChildExecutionEnd,
  ChildExecutionQueueCounts,
  OpenChildPage,
  WithdrawalLease,
} from "./child-queue-results.js";
import {
  activeRowsOfQueueIn,
  activeTenantsIn,
  activeTenantsPageIn,
} from "./in-memory-tenant-queue.js";
import {
  claimedChildIn,
  claimedIsolatedIn,
  endedChildIn,
  hasChildUnderCap,
  hasClaimableChildIn,
  type InMemoryChildClaim,
  listedIsolatedIn,
  openChildrenPageIn,
  requeuedChildIn,
  savedChildIn,
  withdrawnChildIn,
} from "./in-memory-child-queue-ops.js";
import { isMarkedWaitingIn } from "./in-memory-waiting-rows.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";
import { childDemandByRootIn, childDemandIn } from "./in-memory-demand.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import type {
  ActiveTenantsPage,
  ChildDemandByRootPage,
  ChildDemandCounts,
  DemandQuery,
} from "./wake-demand.js";

type ClaimArgs = Parameters<ChildExecutionQueueRepository["hasClaimable"]>;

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

  #claimOf(eligibility?: ChildClaimEligibility, fairness?: QueueClaimFairness): InMemoryChildClaim {
    const { instanceId } = this.applicationContext;
    return { instanceId, eligibility, fairness, now: this.clock.now() };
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
    return stepOf(() => claimedChildIn(this.database, this.#claimOf(eligibility, fairness)));
  }

  hasClaimable(...args: ClaimArgs): Promise<boolean> {
    return stepOf(() => hasClaimableChildIn(this.database, this.#claimOf(...args)));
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
    const claim = this.#claimOf(eligibility, fairness);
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
    lease?: WithdrawalLease,
  ): Promise<boolean> {
    const child = { tenantId, executionId };
    return stepOf(() => withdrawnChildIn(this.database, child, lease, this.clock.now()));
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly QueuedChildExecution[]> {
    return Promise.resolve(
      [...this.database.childQueue.values()].filter(
        (child) => child.tenantId === tenantId && child.rootExecutionId === rootExecutionId,
      ),
    );
  }

  requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    queuedAt: Date,
  ): Promise<boolean> {
    const key = treeKeyOf(tenantId, executionId);
    return stepOf(() => requeuedChildIn(this.database, key, { claimedAt, queuedAt }));
  }

  findOpen(limit: number, after = ""): Promise<OpenChildPage> {
    return Promise.resolve(openChildrenPageIn(this.database, limit, after));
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

  override activeCountsByTenant(options?: {
    readonly areLeasesElsewhere?: boolean | undefined;
  }): Promise<ReadonlyMap<string, number>> {
    return Promise.resolve(
      activeRowsOfQueueIn(this.database, this.database.childQueue, this.clock.now(), options),
    );
  }

  override listActiveTenants(page: {
    readonly limit: number;
    readonly after?: string | undefined;
  }): Promise<ActiveTenantsPage> {
    return Promise.resolve(activeTenantsPageIn(this.database.childQueue, page));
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

  override countDemand(query: DemandQuery = {}): Promise<ChildDemandCounts> {
    return stepOf(() => childDemandIn(this.database, this.clock.now(), query));
  }

  override listDemandByRoot(
    query: Pick<DemandQuery, "buildId" | "primaryBuildId">,
    page: {
      readonly limit: number;
      readonly after?: string | undefined;
      readonly maxRunningIds?: number | undefined;
    },
  ): Promise<ChildDemandByRootPage> {
    return stepOf(() => childDemandByRootIn(this.database, this.clock.now(), query, page));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedChildQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = childQueueProbe(() => this.database);
}
