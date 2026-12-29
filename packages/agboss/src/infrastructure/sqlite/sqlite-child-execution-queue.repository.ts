import type { StoreDescriptor } from "../execution-lease.repository.js";
import { stepOf } from "../in-memory-step.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "../service-data-maps.js";
import { depthOf } from "./sqlite-child-queue-rows.js";
import { isolatedClaimOf, queuedIsolatedOf } from "./sqlite-isolated-claim.js";
import { withdrawnChild } from "./sqlite-child-queue-save.js";
import * as open from "./sqlite-child-queue-open.js";
import { Injectable } from "../../components/decorators.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import { Clock, lazyLoad, RUNTIME_CLOCK } from "../clock.js";
import {
  ChildExecutionQueueRepository,
  type ChildExecutionQueueCounts,
  type ChildExecutionQueueWatch,
  type OpenChildPage,
  type QueuedChildExecution,
  type WithdrawalLease,
} from "../child-execution-queue.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { claimedChildOf, hasClaimableChild, type ChildClaim } from "./sqlite-child-queue-claim.js";
import { hasRowUnderCap } from "./sqlite-fair-claim.js";
import * as state from "./sqlite-tenant-queue-state.js";
import { activeTenantCount, markedWaiting } from "./sqlite-waiting-mark.js";
import type { ChildClaimEligibility } from "../child-claim.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { childDemandByRootOf, childDemandOf } from "./sqlite-wake-demand.js";
import type {
  ActiveTenantsPage,
  ChildDemandByRootPage,
  ChildDemandCounts,
  DemandQuery,
} from "../wake-demand.js";

/**
 * `ChildExecutionQueueRepository` on the application's SQLite file (#333 PR 2): one row per queued
 * child. A claim reads the first `queued` row (the deepest, then the longest waiting) and marks it
 * `running` for this instance in one `BEGIN IMMEDIATE` transaction, so of two instances on one file
 * exactly one claims a child; a completion is one statement matching this instance's running row.
 * Times are the framework clock's milliseconds. Listed in `@Application({ providers })`; needs
 * the application's `SqliteDriver` storage. A child queued by another process wakes this one's
 * claimers through `watchQueued` (#1555), a poll of the file's `data_version`; the sweep claims
 * whatever a missed wake-up left.
 */
@Injectable({ deps: [SqliteConnection, RUNTIME_CLOCK, ApplicationContext] })
export class SqliteChildExecutionQueueRepository extends ChildExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = CHILD_EXECUTION_QUEUE_DATA_MAP;
  static readonly claimsFairly = true;
  static readonly store: StoreDescriptor = { backend: "sqlite" };

  constructor(
    private readonly connection: SqliteConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
  ) {
    super();
  }

  #claimOf(eligibility?: ChildClaimEligibility, fairness?: QueueClaimFairness): ChildClaim {
    const { instanceId } = this.applicationContext;
    return { eligibility, fairness, at: this.clock.now().getTime(), instanceId };
  }
  ping(): Promise<void> {
    return this.connection.ping();
  }
  saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
    return stepOf(() =>
      this.connection.transaction(() => open.savedChildIfAbsent(this.connection.database, child)),
    );
  }
  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    return Promise.resolve(open.findChildRow(this.connection.database, tenantId, executionId));
  }
  claimFirstByStatusQueuedOrderByDepthDesc(
    ...args: Parameters<ChildExecutionQueueRepository["claimFirstByStatusQueuedOrderByDepthDesc"]>
  ): Promise<QueuedChildExecution | undefined> {
    const claim = this.#claimOf(...args);
    return Promise.resolve(
      this.connection.transaction(() => claimedChildOf(this.connection.database, claim)),
    );
  }
  hasClaimable(
    ...args: Parameters<ChildExecutionQueueRepository["hasClaimable"]>
  ): Promise<boolean> {
    return stepOf(() => hasClaimableChild(this.connection.database, this.#claimOf(...args)));
  }
  findQueuedIsolatedWorkerChildren(
    ...args: Parameters<ChildExecutionQueueRepository["findQueuedIsolatedWorkerChildren"]>
  ): Promise<readonly QueuedChildExecution[]> {
    const query = { eligibility: args[1], fairness: args[2], at: this.clock.now().getTime() };
    return Promise.resolve(queuedIsolatedOf(this.connection.database, args[0], query));
  }
  claimIsolatedWorkerByTenantIdAndExecutionId(
    ...args: Parameters<
      ChildExecutionQueueRepository["claimIsolatedWorkerByTenantIdAndExecutionId"]
    >
  ): Promise<QueuedChildExecution | undefined> {
    const claim = {
      tenantId: args[0],
      executionId: args[1],
      ...this.#claimOf(args[2], args[3]),
    };
    return stepOf(() => this.connection.transaction(() => isolatedClaimOf(this.connection, claim)));
  }
  completeByTenantIdAndExecutionId(
    ...args: Parameters<ChildExecutionQueueRepository["completeByTenantIdAndExecutionId"]>
  ): Promise<boolean> {
    const end = {
      tenantId: args[0],
      executionId: args[1],
      end: args[2],
      at: this.clock.now().getTime(),
      instanceId: this.applicationContext.instanceId,
    };
    return Promise.resolve(open.completedChildOf(this.connection.database, end));
  }
  withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
    lease?: WithdrawalLease,
  ): Promise<boolean> {
    const { connection } = this;
    const now = this.clock.now().getTime();
    const child = { tenantId, executionId };
    return stepOf(() =>
      connection.transaction(() => withdrawnChild(connection.database, child, lease, now)),
    );
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly QueuedChildExecution[]> {
    const tree = { tenantId, rootExecutionId };
    return this.connection.serve(() => open.childrenOfTree(this.connection.database, tree));
  }
  requeueIfClaimed(
    ...args: Parameters<ChildExecutionQueueRepository["requeueIfClaimed"]>
  ): Promise<boolean> {
    const claim = {
      tenantId: args[0],
      executionId: args[1],
      claimedAt: args[2],
      queuedAt: args[3],
    };
    return stepOf(() =>
      this.connection.transaction((): boolean =>
        open.requeuedClaimOf(this.connection.database, claim),
      ),
    );
  }
  findOpen(limit: number, after?: string): Promise<OpenChildPage> {
    return stepOf(() => open.openPageOf(this.connection.database, limit, after));
  }
  deleteAllByTenantIdAndRootExecutionId(tenantId: string, rootId: string): Promise<void> {
    open.deletedTreeChildren(this.connection.database, tenantId, rootId);
    return Promise.resolve();
  }
  override countActiveTenants(): Promise<number> {
    return Promise.resolve(activeTenantCount(this.connection.database));
  }
  override activeCountsByTenant(options?: {
    readonly areLeasesElsewhere?: boolean | undefined;
  }): Promise<ReadonlyMap<string, number>> {
    const at = this.clock.now().getTime();
    const db = this.connection.database;
    return Promise.resolve(state.activeCountsOf(db, "child_execution_queue", at, options));
  }
  override listActiveTenants(
    page: Parameters<NonNullable<ChildExecutionQueueRepository["listActiveTenants"]>>[0],
  ): Promise<ActiveTenantsPage> {
    const db = this.connection.database;
    return Promise.resolve(state.activeTenantsPageOf(db, "child_execution_queue", page));
  }
  override markWaitingForChildren(
    ...args: Parameters<NonNullable<ChildExecutionQueueRepository["markWaitingForChildren"]>>
  ): Promise<boolean> {
    const [tenantId, executionId, isWaiting, leaseToken] = args;
    const mark = { tenantId, executionId, isWaiting, leaseToken };
    return Promise.resolve(markedWaiting(this.connection.database, "child_execution_queue", mark));
  }
  override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
    const at = this.clock.now().getTime();
    const db = this.connection.database;
    return Promise.resolve(hasRowUnderCap(db, "child_execution_queue", fairness, at));
  }
  countByStatus(): Promise<ChildExecutionQueueCounts> {
    return Promise.resolve(depthOf(this.connection.database));
  }
  override countDemand(query?: DemandQuery): Promise<ChildDemandCounts> {
    return stepOf(() => childDemandOf(this.connection.database, this.clock.now().getTime(), query));
  }
  override listDemandByRoot(
    ...args: Parameters<NonNullable<ChildExecutionQueueRepository["listDemandByRoot"]>>
  ): Promise<ChildDemandByRootPage> {
    return stepOf(() =>
      childDemandByRootOf(this.connection.database, this.clock.now().getTime(), args[0], args[1]),
    );
  }

  override async watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    const { openedWatch } = await lazyLoad(import("./sqlite-child-queue-watch.js"));
    return this.connection.serve(() => openedWatch(this.connection, onQueued));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, CHILD_EXECUTION_QUEUE_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, CHILD_EXECUTION_QUEUE_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteChildExecutionQueueRepository);
