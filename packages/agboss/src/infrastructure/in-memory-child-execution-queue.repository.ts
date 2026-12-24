import type { StoreDescriptor } from "./execution-lease.repository.js";
import { isGoneInMemory } from "./in-memory-erasure-late.js";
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
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import { queueCountsOf } from "./child-queue-order.js";
import type { ChildClaimEligibility } from "./child-claim.js";
import type {
  ChildExecutionEnd,
  ChildExecutionQueueCounts,
  OpenChildPage,
} from "./child-queue-results.js";
import { byBytes } from "./text-order.js";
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
import { childDemandIn } from "./in-memory-demand.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import type { ChildDemandCounts, DemandQuery } from "./wake-demand.js";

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

  requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    queuedAt: Date,
  ): Promise<boolean> {
    return stepOf(() => {
      const key = treeKeyOf(tenantId, executionId);
      const stored = this.database.childQueue.get(key);
      if (
        stored?.status !== ExecutionRecordStatus.Running ||
        stored.claimedAt?.getTime() !== claimedAt.getTime() ||
        isGoneInMemory(this.database, stored)
      )
        return false;
      const { Queued } = ExecutionRecordStatus;
      const unclaimed = { instanceId: undefined, claimedAt: undefined };
      this.database.childQueue.set(key, { ...stored, status: Queued, queuedAt, ...unclaimed });
      return true;
    });
  }

  findOpen(limit: number, after = ""): Promise<OpenChildPage> {
    const { Queued, Running } = ExecutionRecordStatus;
    const open = [...this.database.childQueue]
      .filter(([, { status }]) => status === Queued || status === Running)
      .filter(([key]) => byBytes(key, after) > 0)
      .sort(([first], [second]) => byBytes(first, second));
    const page = open.slice(0, limit);
    const last = page.at(-1)?.[0];
    return Promise.resolve({
      items: page.map(([, { tenantId, executionId, rootExecutionId }]) => ({
        tenantId,
        executionId,
        rootExecutionId,
      })),
      ...(open.length > limit && last !== undefined ? { nextCursor: last } : {}),
    });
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

  override countDemand(query: DemandQuery = {}): Promise<ChildDemandCounts> {
    return stepOf(() => childDemandIn(this.database, this.clock.now(), query));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedChildQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = childQueueProbe(() => this.database);
}
