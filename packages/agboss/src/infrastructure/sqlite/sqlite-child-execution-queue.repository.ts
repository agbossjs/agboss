import type { StoreDescriptor } from "../execution-lease.repository.js";
import { refusedIfGone } from "./sqlite-erasure-late.js";
import { stepOf } from "../in-memory-step.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "../service-data-maps.js";
import { childOf, dateOf, DepthRow } from "./sqlite-child-queue-rows.js";
import { isolatedClaimOf, queuedIsolatedOf } from "./sqlite-isolated-claim.js";
import { savedChildOf } from "./sqlite-child-queue-save.js";
import { openPageOf, requeuedClaimOf } from "./sqlite-child-queue-open.js";
import { Injectable } from "../../components/decorators.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import { Clock, lazyLoad, RUNTIME_CLOCK } from "../clock.js";
import {
  ChildExecutionQueueRepository,
  type ChildExecutionEnd,
  type ChildExecutionQueueCounts,
  type ChildExecutionQueueWatch,
  type OpenChildPage,
  type QueuedChildExecution,
} from "../child-execution-queue.repository.js";
import type { ChildClaimEligibility } from "../child-claim.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { claimedChildOf } from "./sqlite-child-queue-claim.js";
import { hasRowUnderCap } from "./sqlite-fair-claim.js";
import { activeTenantCount, markedWaiting } from "./sqlite-tenant-queue-state.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { childDemandOf } from "./sqlite-wake-demand.js";
import type { ChildDemandCounts, DemandQuery } from "../wake-demand.js";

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

  ping(): Promise<void> {
    return this.connection.ping();
  }

  saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
    return stepOf(() =>
      this.connection.transaction((): boolean => {
        refusedIfGone(this.connection.database, child, "saveQueuedChild");
        return savedChildOf(this.connection.database, child);
      }),
    );
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    const row = this.connection.database
      .prepare("SELECT * FROM child_execution_queue WHERE tenant_id = ? AND execution_id = ?")
      .get(tenantId, executionId);
    return Promise.resolve(row === undefined ? undefined : childOf(row));
  }

  claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined> {
    const at = this.clock.now().getTime();
    const claim = { eligibility, fairness, at, instanceId: this.applicationContext.instanceId };
    return Promise.resolve(
      this.connection.transaction(() => claimedChildOf(this.connection.database, claim)),
    );
  }

  findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<readonly QueuedChildExecution[]> {
    const read = { eligibility, fairness, at: this.clock.now().getTime() };
    return Promise.resolve(queuedIsolatedOf(this.connection.database, limit, read));
  }

  claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined> {
    const at = this.clock.now().getTime();
    const claim = {
      tenantId,
      executionId,
      instanceId: this.applicationContext.instanceId,
      at,
      eligibility,
      fairness,
    };
    return Promise.resolve(
      this.connection.transaction(() => isolatedClaimOf(this.connection, claim)),
    );
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean> {
    const { changes } = this.connection.database
      .prepare(
        `UPDATE child_execution_queue SET status = ?, ended_at = ?, failure = ?, is_waiting = NULL, fair_charge = NULL
         WHERE tenant_id = ? AND execution_id = ? AND status = ? AND instance_id = ?`,
      )
      .run(
        end.status,
        this.clock.now().getTime(),
        end.failure ?? null,
        tenantId,
        executionId,
        ExecutionRecordStatus.Running,
        this.applicationContext.instanceId,
      );
    return Promise.resolve(Number(changes) === 1);
  }

  withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean> {
    const { changes } = this.connection.database
      .prepare(
        "DELETE FROM child_execution_queue WHERE tenant_id = ? AND execution_id = ? AND status = ?",
      )
      .run(tenantId, executionId, ExecutionRecordStatus.Queued);
    return Promise.resolve(Number(changes) === 1);
  }

  requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    queuedAt: Date,
  ): Promise<boolean> {
    const claim = { tenantId, executionId, claimedAt, queuedAt };
    const { connection } = this;
    return stepOf(() =>
      connection.transaction((): boolean => requeuedClaimOf(connection.database, claim)),
    );
  }

  findOpen(limit: number, after?: string): Promise<OpenChildPage> {
    return stepOf(() => openPageOf(this.connection.database, limit, after));
  }

  deleteAllByTenantIdAndRootExecutionId(tenantId: string, rootExecutionId: string): Promise<void> {
    this.connection.database
      .prepare("DELETE FROM child_execution_queue WHERE tenant_id = ? AND root_execution_id = ?")
      .run(tenantId, rootExecutionId);
    return Promise.resolve();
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
    return Promise.resolve(markedWaiting(this.connection.database, "child_execution_queue", row));
  }

  override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
    const now = this.clock.now().getTime();
    return Promise.resolve(
      hasRowUnderCap(this.connection.database, "child_execution_queue", fairness, now),
    );
  }

  /** One aggregate over the claims index's `status` prefix: the queued and the running rows only. */
  countByStatus(): Promise<ChildExecutionQueueCounts> {
    const { Queued, Running } = ExecutionRecordStatus;
    const row = this.connection.database
      .prepare(
        `SELECT COALESCE(SUM(status = ?), 0) AS queued, COALESCE(SUM(status = ?), 0) AS running,
                MIN(CASE WHEN status = ? THEN queued_at END) AS oldest
         FROM child_execution_queue WHERE status IN (?, ?)`,
      )
      .get(Queued, Running, Queued, Queued, Running);
    const { queued, running, oldest } = DepthRow.parse(row);
    return Promise.resolve({ queued, running, oldestQueuedAt: dateOf(oldest) });
  }

  override countDemand(query?: DemandQuery): Promise<ChildDemandCounts> {
    return stepOf(() => childDemandOf(this.connection.database, this.clock.now().getTime(), query));
  }

  /**
   * The wake-up of the file's other connections (#1555): `onQueued` is called, within
   * `QUEUE_WATCH_EVERY`, when another process — or another connection — committed and a child is
   * queued. The watch is loaded when one opens (a store nobody waits on never loads it), and opened
   * in a served group: its first reading of the file is taken between two operations. A file that
   * cannot be read rejects, as an open that failed does (the claimers warn and try again).
   */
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
