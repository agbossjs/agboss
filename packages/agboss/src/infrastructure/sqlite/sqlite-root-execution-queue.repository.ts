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
import type { DemandQuery } from "../wake-demand.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
  type QueuedRootsOfThread,
} from "../root-execution-queue.repository.js";
import type {
  EnqueueRootOutcome,
  KeptRoot,
  RootExecutionQueueCounts,
  RunningRootPage,
} from "../root-queue-results.js";
import type { CodecBlocked, RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";
import type { ChildExecutionQueueWatch } from "../child-queue-results.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { rootOf } from "./sqlite-root-queue-rows.js";
import { releasedKey, savedRoot } from "./sqlite-root-queue-save.js";
import { codecBlockedOf, countsOf, runningPageOf } from "./sqlite-root-queue-reads.js";
import {
  expiredRootsDeleted,
  openOfThread,
  unpinnedOfExperiment,
  withdrawnRoot,
} from "./sqlite-root-queue-withdraw.js";
import { hasRowUnderCap } from "./sqlite-fair-claim.js";
import { activeTenantCount, markedWaiting } from "./sqlite-tenant-queue-state.js";
import { claimedRootOf, requeuedRoot } from "./sqlite-root-queue-claim.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { parked, parkedPageOf, unparked } from "./sqlite-root-queue-parked.js";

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

  ping(): Promise<void> {
    return this.connection.ping();
  }

  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    // the time is read under the file's write lock: a save that waited for it may be late by then
    return stepOf(() =>
      this.connection.transaction(() =>
        savedRoot(this.connection.database, root, this.clock.now().getTime()),
      ),
    );
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    const row = this.connection.database
      .prepare("SELECT * FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ?")
      .get(tenantId, executionId);
    return Promise.resolve(row === undefined ? undefined : rootOf(row));
  }

  claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedRootExecution | undefined> {
    const { instanceId } = this.applicationContext;
    const claim = { eligibility, codecs, fairness, at: this.clock.now().getTime(), instanceId };
    return Promise.resolve(
      this.connection.transaction(() => claimedRootOf(this.connection.database, claim)),
    );
  }

  override countActiveTenants(): Promise<number> {
    return Promise.resolve(activeTenantCount(this.connection.database));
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
    const now = this.clock.now().getTime();
    return Promise.resolve(
      hasRowUnderCap(this.connection.database, "root_execution_queue", fairness, now),
    );
  }

  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return Promise.resolve(codecBlockedOf(this.connection.database, codecs, limit));
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    const claim = { tenantId, executionId, claimedAt: claimedAt.getTime() };
    const { connection } = this;
    return stepOf(() => connection.transaction(() => requeuedRoot(connection.database, claim)));
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#updated(
      `UPDATE root_execution_queue SET status = ?, ended_at = ?, is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?`,
      [status, this.clock.now().getTime(), tenantId, executionId],
      [ExecutionRecordStatus.Running, claimedAt.getTime()],
    );
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#updated(
      `UPDATE root_execution_queue SET status = ?, ended_at = ?, is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND instance_id = ?`,
      [status, this.clock.now().getTime(), tenantId, executionId],
      [ExecutionRecordStatus.Running, this.applicationContext.instanceId],
    );
  }

  /** `true` when `sql`, run with the SET values and then the WHERE values, changed exactly one row. */
  #updated(
    sql: string,
    first: readonly (string | number)[],
    then: readonly (string | number)[],
  ): Promise<boolean> {
    const { changes } = this.connection.database.prepare(sql).run(...first, ...then);
    return Promise.resolve(Number(changes) === 1);
  }

  parkByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    claimedAt?: Date,
  ): Promise<boolean> {
    return stepOf(() => parked(this.connection, { tenantId, executionId, claimedAt }));
  }

  unparkByTenantIdAndExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() => unparked(this.connection.database, { tenantId, executionId }));
  }

  findParked(limit: number, after?: string): Promise<RunningRootPage> {
    return stepOf(() => parkedPageOf(this.connection.database, limit, after));
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    const at = this.clock.now().getTime();
    return Promise.resolve(withdrawnRoot(this.connection, at, { tenantId, executionId }));
  }

  findOpenByThread(roots: QueuedRootsOfThread): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() => openOfThread(this.connection, roots));
  }

  releaseKey(tenantId: string, executionId: string): Promise<void> {
    return stepOf(() => {
      releasedKey(this.connection.database, { tenantId, executionId });
    });
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    return Promise.resolve(unpinnedOfExperiment(this.connection, this.clock.now(), experimentId));
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    return Promise.resolve(runningPageOf(this.connection.database, limit, after));
  }

  /** Rows of trees already erased go first, whatever the cutoff: an older release's erasure left them (`markedRootsErased`). */
  async deleteExpiredBefore(cutoff: Date, kept: readonly KeptRoot[] = []): Promise<number> {
    const { markedRootsErased } = await lazyLoad(import("./sqlite-erase-marked.js"));
    const { connection } = this;
    const served = <T>(run: () => T) => connection.serve(() => connection.transaction(run));
    const finished = await markedRootsErased({
      step: (batch) => served(() => batch(connection.database)),
      scrub: this.scrubStorage,
    });
    // after an await the gate no longer covers this call: the removal is served again
    const times = { at: cutoff.getTime(), now: this.clock.now().getTime() };
    return finished + (await served(() => expiredRootsDeleted(connection.database, times, kept)));
  }

  /** One aggregate over the claims index's `status` prefix: the queued, the running and the paused rows only. */
  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(countsOf(this.connection.database));
  }

  override countDemand(query?: DemandQuery): Promise<number> {
    return stepOf(() => waitingRootsOf(this.connection.database, this.clock.now(), query));
  }

  /** The wake-up of the file's other connections: `onQueued` is called within one poll when another process queued a root. */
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
