import type { StoreDescriptor } from "./execution-lease.repository.js";
import { waitingRootsIn } from "./in-memory-wake-queues.js";
import type { DemandQuery } from "./wake-demand.js";
import { inMemoryProbing, rootQueueRows } from "./in-memory-tree-probe.js";
import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { StoreClock } from "./clock.js";
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import { erasing } from "./in-memory-erase.js";
import { erasedRootQueue } from "./in-memory-erase-root-queue.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { stepOf } from "./in-memory-step.js";
import {
  byBytes,
  codecBlockedIn,
  enqueuedIn,
  openOfThreadIn,
  releasedKeyIn,
  releasedPinsIn,
  withdrawnRootIn,
} from "./in-memory-root-queue-ops.js";
import {
  claimedRootIn,
  endedIn,
  expiredDeletedIn,
  isClaimOf,
  requeuedIn,
} from "./in-memory-root-queue-claims.js";
import type { CodecBlocked, RootClaimCodecs, RootClaimEligibility } from "./root-claim.js";
import {
  rootCountsOf,
  type EnqueueRootOutcome,
  type KeptRoot,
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
import { activeTenantsIn, anyUnderCap } from "./in-memory-tenant-queue.js";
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
    return stepOf(() => enqueuedIn(this.database, this.clock.now(), root));
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    return Promise.resolve(this.database.rootQueue.get(treeKeyOf(tenantId, executionId)));
  }

  claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedRootExecution | undefined> {
    const { instanceId } = this.applicationContext;
    return stepOf(() =>
      claimedRootIn(this.database, {
        instanceId,
        eligibility,
        codecs,
        fairness,
        now: this.clock.now(),
      }),
    );
  }

  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return stepOf(() => codecBlockedIn(this.database, codecs, limit));
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return stepOf(() => requeuedIn(this.database, treeKeyOf(tenantId, executionId), claimedAt));
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const end = { status, at: this.clock.now() };
    return stepOf(() =>
      endedIn(this.database, treeKeyOf(tenantId, executionId), end, isClaimOf(claimedAt)),
    );
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const end = { status, at: this.clock.now() };
    const { instanceId } = this.applicationContext;
    return stepOf(() =>
      endedIn(
        this.database,
        treeKeyOf(tenantId, executionId),
        end,
        (root) => root.instanceId === instanceId,
      ),
    );
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() =>
      withdrawnRootIn(this.database, this.clock.now(), { tenantId, executionId }),
    );
  }

  findOpenByThread(roots: QueuedRootsOfThread): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() => openOfThreadIn(this.database, roots));
  }

  releaseKey(tenantId: string, executionId: string): Promise<void> {
    return stepOf(() => {
      releasedKeyIn(this.database, { tenantId, executionId });
    });
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    return stepOf(() => releasedPinsIn(this.database, experimentId));
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    const running = [...this.database.rootQueue]
      .filter(
        ([key, root]) =>
          root.status === ExecutionRecordStatus.Running && byBytes(key, after ?? "") > 0,
      )
      // by key, as a store compares its text bytes, whatever order the rows were saved in
      .sort(([first], [second]) => byBytes(first, second));
    const page = running.slice(0, limit);
    const last = page.at(-1)?.[0];
    return Promise.resolve({
      items: page.map(([, root]) => root),
      ...(running.length > limit && last !== undefined ? { nextCursor: last } : {}),
    });
  }

  deleteExpiredBefore(cutoff: Date, kept: readonly KeptRoot[] = []): Promise<number> {
    return stepOf(
      () => markedRootsErased(this.database) + expiredDeletedIn(this.database, cutoff, kept),
    );
  }

  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(rootCountsOf(this.database.rootQueue.values()));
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
    const { rootQueue, rootQueueWatchers } = this.database;
    const mark = { key: treeKeyOf(tenantId, executionId), isWaiting, leaseToken };
    return stepOf(() => {
      const isMarked = isMarkedWaitingIn(this.database, rootQueue, mark);
      if (isMarked && isWaiting) for (const wake of rootQueueWatchers) wake();
      return isMarked;
    });
  }

  override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
    const queued = [...this.database.rootQueue.values()].filter(
      (root) => root.status === ExecutionRecordStatus.Queued && root.erased !== true,
    );
    return Promise.resolve(anyUnderCap(this.database, queued, { fairness, now: this.clock.now() }));
  }

  override countDemand(query: DemandQuery = {}): Promise<number> {
    return stepOf(() => waitingRootsIn(this.database, this.clock.now(), query));
  }

  override watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    this.database.rootQueueWatchers.add(onQueued);
    return Promise.resolve({
      close: () => {
        this.database.rootQueueWatchers.delete(onQueued);
        return Promise.resolve();
      },
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedRootQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, rootQueueRows);
}
