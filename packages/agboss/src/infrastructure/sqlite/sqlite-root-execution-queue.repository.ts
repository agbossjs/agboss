import type { StoreDescriptor } from "../execution-lease.repository.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import type { DataMap } from "../data-map.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "../service-data-maps.js";
import { stepOf } from "../in-memory-step.js";
import { Injectable } from "../../components/decorators.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import { lazyLoad, StoreClock } from "../clock.js";
import { waitingRootsOf } from "./sqlite-wake-queues.js";
import { type ActiveTenantsPage, type DemandQuery } from "../wake-demand.js";
import * as variants from "./sqlite-root-queue-variants.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
  type QueuedRootsOfThread,
} from "../root-execution-queue.repository.js";
import type {
  EndedOfVariant,
  EnqueueRootOutcome,
  KeptRoot,
  QueuedOfVariant,
  RootExecutionQueueCounts,
  RunningRootPage,
} from "../root-queue-results.js";
import type { CodecBlocked, RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";
import type { ChildExecutionQueueWatch } from "../child-queue-results.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { releasedKey, savedRoot } from "./sqlite-root-queue-save.js";
import * as reads from "./sqlite-root-queue-reads.js";
import * as withdraw from "./sqlite-root-queue-withdraw.js";
import { hasRowUnderCap } from "./sqlite-fair-claim.js";
import { activeCountsOf, activeTenantsPageOf } from "./sqlite-tenant-queue-state.js";
import { activeTenantCount, markedWaiting } from "./sqlite-waiting-mark.js";
import * as qClaim from "./sqlite-root-queue-claim.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import * as qParked from "./sqlite-root-queue-parked.js";

/**
 * `RootExecutionQueueRepository` on the application's SQLite file (#1614): one row per accepted root. A claim reads the
 * longest-waiting `queued` row and marks it `running` for this instance in one `BEGIN IMMEDIATE` transaction, so of two
 * instances on one file exactly one claims a root; a business key is unique per tenant (a partial unique index) and decided
 * in the one transaction that saves the row. Times are the stores' milliseconds (`StoreClock`, #1615: the end of a schedule's claim is compared with them). Listed in
 * `@Application({ providers })`; needs the application's `SqliteDriver` storage. A root queued by another process wakes this
 * one's claimers through `watchQueued`, a poll of the file's `data_version`.
 */
@Injectable({ deps: [SqliteConnection, StoreClock, ApplicationContext] })
export class SqliteRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;
  static readonly claimsFairly = true;
  static readonly store: StoreDescriptor = { backend: "sqlite" };

  constructor(
    private readonly connection: SqliteConnection,
    private readonly clock: Pick<StoreClock, "now">,
    private readonly applicationContext: ApplicationContext,
  ) {
    super();
  }

  #now(): number {
    return this.clock.now().getTime();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }
  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    const db = this.connection.database;
    return stepOf(() => this.connection.transaction(() => savedRoot(db, root, this.#now())));
  }
  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    return Promise.resolve(reads.findRootRow(this.connection.database, tenantId, executionId));
  }
  claimNextQueued(
    ...args: Parameters<RootExecutionQueueRepository["claimNextQueued"]>
  ): Promise<QueuedRootExecution | undefined> {
    const [eligibility, codecs, fairness, refused] = args;
    const { instanceId } = this.applicationContext;
    const claim = { eligibility, codecs, fairness, refused, at: this.#now(), instanceId };
    return Promise.resolve(
      this.connection.transaction(() => qClaim.claimedRootOf(this.connection.database, claim)),
    );
  }
  override countActiveTenants(): Promise<number> {
    return Promise.resolve(activeTenantCount(this.connection.database));
  }
  override activeCountsByTenant(
    ...a: Parameters<NonNullable<RootExecutionQueueRepository["activeCountsByTenant"]>>
  ): Promise<ReadonlyMap<string, number>> {
    return Promise.resolve(
      activeCountsOf(this.connection.database, "root_execution_queue", this.#now(), a[0]),
    );
  }
  override listActiveTenants(
    ...a: Parameters<NonNullable<RootExecutionQueueRepository["listActiveTenants"]>>
  ): Promise<ActiveTenantsPage> {
    return Promise.resolve(
      activeTenantsPageOf(this.connection.database, "root_execution_queue", a[0]),
    );
  }
  override markWaitingForChildren(
    tenantId: string,
    executionId: string,
    isWaiting: boolean,
    leaseToken: number,
  ): Promise<boolean> {
    const row = { tenantId, executionId, isWaiting, leaseToken };
    return Promise.resolve(markedWaiting(this.connection.database, "root_execution_queue", row));
  }
  override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
    const db = this.connection.database;
    // Stryker disable next-line StringLiteral: equivalent: tablesOf only compares table against "child_execution_queue" and selects WAITING_ROOTS otherwise
    return Promise.resolve(hasRowUnderCap(db, "root_execution_queue", fairness, this.#now()));
  }
  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return Promise.resolve(reads.codecBlockedOf(this.connection.database, codecs, limit));
  }
  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    const claim = { tenantId, executionId, claimedAt: claimedAt.getTime() };
    return stepOf(() =>
      this.connection.transaction(() => qClaim.requeuedRoot(this.connection.database, claim)),
    );
  }
  completeIfClaimed(
    ...args: Parameters<RootExecutionQueueRepository["completeIfClaimed"]>
  ): Promise<boolean> {
    const [tenantId, executionId, claimedAt, status] = args;
    const by = { column: "claimed_at", value: claimedAt.getTime() } as const;
    return this.#ended({ tenantId, executionId, status }, by);
  }
  completeByTenantIdAndExecutionId(
    ...args: Parameters<RootExecutionQueueRepository["completeByTenantIdAndExecutionId"]>
  ): Promise<boolean> {
    const [tenantId, executionId, status] = args;
    const by = { column: "instance_id", value: this.applicationContext.instanceId } as const;
    return this.#ended({ tenantId, executionId, status }, by);
  }

  #ended(end: Omit<qClaim.EndOfRoot, "at">, by: qClaim.ClaimedBy): Promise<boolean> {
    const at = this.#now();
    return Promise.resolve(qClaim.endedRoot(this.connection.database, { ...end, at }, by));
  }
  parkByTenantIdAndExecutionId(
    ...args: Parameters<RootExecutionQueueRepository["parkByTenantIdAndExecutionId"]>
  ): Promise<boolean> {
    const [tenantId, executionId, claimedAt] = args;
    return stepOf(() => qParked.parked(this.connection, { tenantId, executionId, claimedAt }));
  }
  unparkByTenantIdAndExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() => qParked.unparked(this.connection.database, { tenantId, executionId }));
  }
  findParked(limit: number, after?: string): Promise<RunningRootPage> {
    return stepOf(() => qParked.parkedPageOf(this.connection.database, limit, after));
  }
  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    const id = { tenantId, executionId };
    return Promise.resolve(withdraw.withdrawnRoot(this.connection, this.#now(), id));
  }
  findOpenByThread(roots: QueuedRootsOfThread): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() => withdraw.openOfThread(this.connection, roots));
  }
  releaseKey(tenantId: string, executionId: string): Promise<void> {
    return stepOf(() => {
      releasedKey(this.connection.database, { tenantId, executionId });
    });
  }
  releasePinnedBuildForExperiment(experimentId: string, variantId?: string): Promise<number> {
    const run = variants.releasedOfExperiment;
    return Promise.resolve(run(this.connection, this.#now(), experimentId, variantId));
  }
  releaseUnstartablePins(eligibility: RootClaimEligibility, queuedBefore: Date): Promise<number> {
    const run = variants.releasedUnstartable;
    return Promise.resolve(run(this.connection, this.#now(), eligibility, queuedBefore));
  }

  queuedOfVariants(): Promise<readonly QueuedOfVariant[]> {
    return Promise.resolve(variants.queuedOfVariantsOf(this.connection.database));
  }

  endedOfExperiment(experimentId: string): Promise<readonly EndedOfVariant[]> {
    return Promise.resolve(variants.endedOfExperimentOf(this.connection.database, experimentId));
  }
  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    return Promise.resolve(reads.runningPageOf(this.connection.database, limit, after));
  }
  deleteExpiredBefore(cutoff: Date, kept: readonly KeptRoot[] = []): Promise<number> {
    const times = { at: cutoff.getTime(), now: this.#now() };
    return withdraw.expiredRootsErasedAndDeleted(this.connection, this.scrubStorage, times, kept);
  }
  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(reads.countsOf(this.connection.database));
  }
  override countDemand(query?: DemandQuery): Promise<number> {
    return stepOf(() => waitingRootsOf(this.connection.database, this.clock.now(), query));
  }
  override async watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    const { openedWatch } = await lazyLoad(import("./sqlite-child-queue-watch.js"));
    return this.connection.serve(() =>
      openedWatch(this.connection, onQueued, "root_execution_queue"),
    );
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037): a keyed row is tombstoned, any other deleted. */
  readonly eraseData = erasingOn(() => this.connection, ROOT_EXECUTION_QUEUE_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, ROOT_EXECUTION_QUEUE_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteRootExecutionQueueRepository);
