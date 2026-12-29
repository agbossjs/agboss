import type { StoreDescriptor } from "./execution-lease.repository.js";
import { waitingRootsIn } from "./in-memory-wake-queues.js";
import type { ActiveTenantsPage, DemandQuery } from "./wake-demand.js";
import { inMemoryProbing, rootQueueRows } from "./in-memory-tree-probe.js";
import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { StoreClock } from "./clock.js";
import { erasing } from "./in-memory-erase.js";
import { erasedRootQueue } from "./in-memory-erase-root-queue.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { stepOf } from "./in-memory-step.js";
import * as ops from "./in-memory-root-queue-ops.js";
import * as qParked from "./in-memory-root-queue-parked.js";
import * as claims from "./in-memory-root-queue-claims.js";
import type { CodecBlocked, RootClaimCodecs, RootClaimEligibility } from "./root-claim.js";
import * as variants from "./in-memory-root-queue-variants.js";
import {
  isParkedRoot,
  rootCountsOf,
  type EndedOfVariant,
  type EnqueueRootOutcome,
  type KeptRoot,
  type QueuedOfVariant,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "./root-queue-results.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
  type QueuedRootsOfThread,
} from "./root-execution-queue.repository.js";
import { markedRootsErased } from "./in-memory-erase-marked.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import * as tenants from "./in-memory-tenant-queue.js";
import { isMarkedWaitingIn } from "./in-memory-waiting-rows.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";
import type { ChildExecutionQueueWatch } from "./child-queue-results.js";

/**
 * The built-in default: the queue in this instance's memory — every operation is one synchronous step, so it is atomic.
 * The instances of one test share it (`testWith(App, { instances: 2 })`).
 */
@Injectable({ deps: [StoreClock, ApplicationContext, IN_MEMORY_DATABASE] })
export class InMemoryRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;
  static readonly claimsFairly = true;
  static readonly store: StoreDescriptor = { backend: "in-memory" };

  constructor(
    private readonly clock: Pick<StoreClock, "now">,
    private readonly applicationContext: ApplicationContext,
    private readonly database: InMemoryDatabase,
  ) {
    super();
  }

  /** The same queue as another instance sees it. */
  asWorker(instanceId: string): InMemoryRootExecutionQueueRepository {
    const context = applicationContextAs(this.applicationContext, instanceId);
    return new InMemoryRootExecutionQueueRepository(this.clock, context, this.database);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    return stepOf(() => ops.enqueuedIn(this.database, this.clock.now(), root));
  }
  findByTenantIdAndExecutionId(
    ...args: Parameters<RootExecutionQueueRepository["findByTenantIdAndExecutionId"]>
  ): Promise<QueuedRootExecution | undefined> {
    return Promise.resolve(this.database.rootQueue.get(treeKeyOf(args[0], args[1])));
  }
  claimNextQueued(
    ...args: Parameters<RootExecutionQueueRepository["claimNextQueued"]>
  ): Promise<QueuedRootExecution | undefined> {
    const [eligibility, codecs, fairness, refused] = args;
    const { instanceId } = this.applicationContext;
    const claim = { instanceId, eligibility, codecs, fairness, refused };
    return stepOf(() => claims.claimedRootIn(this.database, { ...claim, now: this.clock.now() }));
  }
  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return stepOf(() => ops.codecBlockedIn(this.database, codecs, limit));
  }
  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return stepOf(() =>
      claims.requeuedIn(this.database, treeKeyOf(tenantId, executionId), claimedAt),
    );
  }
  completeIfClaimed(
    ...args: Parameters<RootExecutionQueueRepository["completeIfClaimed"]>
  ): Promise<boolean> {
    const [tenantId, executionId, claimedAt, status] = args;
    const end = { status, at: this.clock.now() };
    const key = treeKeyOf(tenantId, executionId);
    return stepOf(() => claims.endedIn(this.database, key, end, claims.isClaimOf(claimedAt)));
  }
  completeByTenantIdAndExecutionId(
    ...args: Parameters<RootExecutionQueueRepository["completeByTenantIdAndExecutionId"]>
  ): Promise<boolean> {
    const [tenantId, executionId, status] = args;
    const end = { status, at: this.clock.now() };
    const { instanceId } = this.applicationContext;
    const key = treeKeyOf(tenantId, executionId);
    return stepOf(() => claims.endedIn(this.database, key, end, claims.isHeldBy(instanceId)));
  }
  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() =>
      ops.withdrawnRootIn(this.database, this.clock.now(), { tenantId, executionId }),
    );
  }
  findOpenByThread(roots: QueuedRootsOfThread): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() => ops.openOfThreadIn(this.database, roots));
  }
  releaseKey(tenantId: string, executionId: string): Promise<void> {
    return stepOf(() => {
      ops.releasedKeyIn(this.database, { tenantId, executionId });
    });
  }
  releasePinnedBuildForExperiment(experimentId: string, variantId?: string): Promise<number> {
    return stepOf(() =>
      variants.releasedOfExperimentIn(this.database, this.clock.now(), experimentId, variantId),
    );
  }

  releaseUnstartablePins(eligibility: RootClaimEligibility, queuedBefore: Date): Promise<number> {
    return stepOf(() =>
      variants.releasedUnstartableIn(this.database, this.clock.now(), eligibility, queuedBefore),
    );
  }

  queuedOfVariants(): Promise<readonly QueuedOfVariant[]> {
    return Promise.resolve(variants.queuedOfVariantsIn(this.database));
  }

  endedOfExperiment(experimentId: string): Promise<readonly EndedOfVariant[]> {
    return Promise.resolve(variants.endedOfExperimentIn(this.database, experimentId));
  }
  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    return stepOf(() => qParked.rootPageIn(this.database, qParked.isRunningRoot, limit, after));
  }
  parkByTenantIdAndExecutionId(
    ...args: Parameters<RootExecutionQueueRepository["parkByTenantIdAndExecutionId"]>
  ): Promise<boolean> {
    const [tenantId, executionId, claimedAt] = args;
    return stepOf(() => qParked.parkedIn(this.database, { tenantId, executionId }, claimedAt));
  }
  unparkByTenantIdAndExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() => qParked.unparkedIn(this.database, { tenantId, executionId }));
  }
  findParked(limit: number, after?: string): Promise<RunningRootPage> {
    return stepOf(() => qParked.rootPageIn(this.database, isParkedRoot, limit, after));
  }
  deleteExpiredBefore(cutoff: Date, kept: readonly KeptRoot[] = []): Promise<number> {
    const times = { cutoff, now: this.clock.now() };
    return stepOf(
      () => markedRootsErased(this.database) + claims.expiredDeletedIn(this.database, times, kept),
    );
  }
  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(rootCountsOf(this.database.rootQueue.values()));
  }
  override countActiveTenants(): Promise<number> {
    return Promise.resolve(tenants.activeTenantsIn(this.database));
  }
  override activeCountsByTenant(options?: {
    readonly areLeasesElsewhere?: boolean | undefined;
  }): Promise<ReadonlyMap<string, number>> {
    const queue = this.database.rootQueue;
    return Promise.resolve(
      tenants.activeRowsOfQueueIn(this.database, queue, this.clock.now(), options),
    );
  }
  override listActiveTenants(
    page: Parameters<NonNullable<RootExecutionQueueRepository["listActiveTenants"]>>[0],
  ): Promise<ActiveTenantsPage> {
    return Promise.resolve(tenants.activeTenantsPageIn(this.database.rootQueue, page));
  }

  override markWaitingForChildren(
    tenantId: string,
    executionId: string,
    isWaiting: boolean,
    leaseToken: number,
  ): Promise<boolean> {
    const { rootQueue, rootQueueWatchers } = this.database;
    const mark = { key: treeKeyOf(tenantId, executionId), isWaiting, leaseToken };
    return stepOf(() => {
      const isMarked = isMarkedWaitingIn(this.database, rootQueue, mark);
      if (isMarked && isWaiting) for (const wake of rootQueueWatchers) wake();
      return isMarked;
    });
  }

  override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
    const queued = ops.claimableIn(this.database);
    return Promise.resolve(
      tenants.anyUnderCap(this.database, queued, { fairness, now: this.clock.now() }),
    );
  }

  override countDemand(query: DemandQuery = {}): Promise<number> {
    return stepOf(() => waitingRootsIn(this.database, this.clock.now(), query));
  }

  override watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    return stepOf(() => qParked.watchedIn(this.database, onQueued));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedRootQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, rootQueueRows);
}
