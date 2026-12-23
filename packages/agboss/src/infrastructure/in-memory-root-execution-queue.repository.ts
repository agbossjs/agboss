import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import { erasing } from "./in-memory-erase.js";
import { erasedRootQueue } from "./in-memory-erase-root-queue.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { stepOf } from "./in-memory-step.js";
import {
  claimableIn,
  codecBlockedIn,
  enqueuedIn,
  withdrawnOfThreadIn,
  openOfThreadIn,
  releasedKeyIn,
  withdrawnRootIn,
} from "./in-memory-root-queue-ops.js";
import type { CodecBlocked, RootClaimCodecs, RootClaimEligibility } from "./root-claim.js";
import {
  claimedRoot,
  isKeyExpired,
  rootClaimOrder,
  rootCountsOf,
  type EnqueueRootOutcome,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "./root-queue-results.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
} from "./root-execution-queue.repository.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import type { ChildExecutionQueueWatch } from "./child-queue-results.js";

/** Whether the key of an in-memory row is one of a queued row the claim may take. */
/** Two texts as a store compares them: by their UTF-8 bytes, the order of the cursor and of the page alike. */
const byBytes = (first: string, second: string): number =>
  Buffer.compare(Buffer.from(first), Buffer.from(second));

/**
 * The built-in default: the queue in this instance's memory — every operation is one synchronous step, so it is atomic.
 * The instances of one test share it (`testWith(App, { instances: 2 })`).
 */
@Injectable({ deps: [RUNTIME_CLOCK, ApplicationContext, IN_MEMORY_DATABASE] })
export class InMemoryRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;

  constructor(
    private readonly clock: Clock,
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
  ): Promise<QueuedRootExecution | undefined> {
    return stepOf(() => {
      const [first] = claimableIn(this.database, eligibility, codecs).sort(rootClaimOrder);
      if (first === undefined) return undefined;
      const claimed = claimedRoot(first, this.applicationContext.instanceId, this.clock.now());
      this.database.rootQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
      return claimed;
    });
  }

  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return stepOf(() => codecBlockedIn(this.database, codecs, limit));
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return stepOf(() => {
      const key = treeKeyOf(tenantId, executionId);
      const stored = this.database.rootQueue.get(key);
      if (
        stored?.status !== ExecutionRecordStatus.Running ||
        stored.claimedAt?.getTime() !== claimedAt.getTime()
      )
        return false;
      this.database.rootQueue.set(key, {
        ...stored,
        status: ExecutionRecordStatus.Queued,
        instanceId: undefined,
        claimedAt: undefined,
      });
      for (const wake of this.database.rootQueueWatchers) wake();
      return true;
    });
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return stepOf(() => {
      const key = treeKeyOf(tenantId, executionId);
      const stored = this.database.rootQueue.get(key);
      if (
        stored?.status !== ExecutionRecordStatus.Running ||
        stored.claimedAt?.getTime() !== claimedAt.getTime()
      )
        return false;
      this.database.rootQueue.set(key, { ...stored, status, endedAt: this.clock.now() });
      return true;
    });
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return stepOf(() => {
      const key = treeKeyOf(tenantId, executionId);
      const stored = this.database.rootQueue.get(key);
      if (
        stored?.status !== ExecutionRecordStatus.Running ||
        stored.instanceId !== this.applicationContext.instanceId
      )
        return false;
      this.database.rootQueue.set(key, { ...stored, status, endedAt: this.clock.now() });
      return true;
    });
  }

  withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() =>
      withdrawnOfThreadIn(this.database, this.clock.now(), { tenantId, threadId }),
    );
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() =>
      withdrawnRootIn(this.database, this.clock.now(), { tenantId, executionId }),
    );
  }

  findOpenByThread(tenantId: string, threadId: string): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() => openOfThreadIn(this.database, { tenantId, threadId }));
  }

  releaseKey(tenantId: string, executionId: string): Promise<void> {
    return stepOf(() => {
      releasedKeyIn(this.database, { tenantId, executionId });
    });
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    return stepOf(() => {
      let count = 0;
      for (const [key, root] of [...this.database.rootQueue]) {
        if (root.experimentId !== experimentId || root.status !== ExecutionRecordStatus.Queued)
          continue;
        count += 1;
        if (root.isShadowDryRun === true) this.database.rootQueue.delete(key);
        else this.database.rootQueue.set(key, { ...root, targetBuildId: undefined });
      }
      return count;
    });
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

  deleteExpiredBefore(cutoff: Date): Promise<number> {
    return stepOf(() => {
      let count = 0;
      for (const [key, root] of [...this.database.rootQueue]) {
        const isEnded = root.endedAt !== undefined && root.endedAt.getTime() < cutoff.getTime();
        const isKept = root.idempotencyKeyDigest !== undefined && !isKeyExpired(root, cutoff);
        if (!isEnded || isKept) continue;
        this.database.rootQueue.delete(key);
        count += 1;
      }
      return count;
    });
  }

  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(rootCountsOf(this.database.rootQueue.values()));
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
}
