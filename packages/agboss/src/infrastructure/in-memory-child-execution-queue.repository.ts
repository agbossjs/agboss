import { refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { stepOf } from "./in-memory-step.js";
import { erasing, erasedChildQueue, childQueueProbe } from "./in-memory-erase.js";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import { ChildPlacement } from "../flow/child-placement.js";
import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import {
  ChildExecutionQueueRepository,
  type QueuedChildExecution,
} from "./child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import {
  canRequeue,
  claimedRow,
  generalClaimable,
  isolatedClaimable,
  queueCountsOf,
} from "./child-queue-order.js";
import { mayClaim, type ChildClaimEligibility } from "./child-claim.js";
import type { ChildExecutionEnd, ChildExecutionQueueCounts } from "./child-queue-results.js";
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
    return stepOf(() => this.#saved(child));
  }

  #saved(child: QueuedChildExecution): boolean {
    refusedIfGoneInMemory(this.database, child, "saveQueuedChild");
    const key = treeKeyOf(child.tenantId, child.executionId);
    const stored = this.database.childQueue.get(key);
    if (stored !== undefined && !canRequeue(stored, child)) return false;
    this.database.childQueue.set(key, {
      ...child,
      status: ExecutionRecordStatus.Queued,
      instanceId: undefined,
      claimedAt: undefined,
      endedAt: undefined,
      failure: undefined,
    });
    return true;
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    return Promise.resolve(this.database.childQueue.get(treeKeyOf(tenantId, executionId)));
  }

  claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const [first] = generalClaimable(
      this.database.childQueue.values(),
      this.applicationContext.instanceId,
      eligibility,
    );
    if (first === undefined) return Promise.resolve(undefined);
    const claimed = claimedRow(first, this.applicationContext.instanceId, this.clock.now());
    this.database.childQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
    return Promise.resolve(claimed);
  }

  findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
  ): Promise<readonly QueuedChildExecution[]> {
    return Promise.resolve(
      isolatedClaimable(this.database.childQueue.values(), eligibility).slice(0, limit),
    );
  }

  claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const key = treeKeyOf(tenantId, executionId);
    const stored = this.database.childQueue.get(key);
    if (
      stored?.status !== ExecutionRecordStatus.Queued ||
      stored.placement !== ChildPlacement.IsolatedWorker ||
      !mayClaim(stored, eligibility)
    )
      return Promise.resolve(undefined);
    const claimed = claimedRow(stored, this.applicationContext.instanceId, this.clock.now());
    this.database.childQueue.set(key, claimed);
    return Promise.resolve(claimed);
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean> {
    const key = treeKeyOf(tenantId, executionId);
    const stored = this.database.childQueue.get(key);
    const isOwn =
      stored?.status === ExecutionRecordStatus.Running &&
      stored.instanceId === this.applicationContext.instanceId;
    if (stored === undefined || !isOwn) return Promise.resolve(false);
    this.database.childQueue.set(key, {
      ...stored,
      status: end.status,
      endedAt: this.clock.now(),
      failure: end.failure,
    });
    return Promise.resolve(true);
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

  override countDemand(query: DemandQuery = {}): Promise<ChildDemandCounts> {
    return stepOf(() => childDemandIn(this.database, this.clock.now(), query));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedChildQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = childQueueProbe(() => this.database);
}
