import { erasingOn } from "./sqlite-erase-by-map.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import type { DataMap } from "../data-map.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "../service-data-maps.js";
import { stepOf } from "../in-memory-step.js";
import { Injectable } from "../../components/decorators.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import { Clock, lazyLoad, RUNTIME_CLOCK } from "../clock.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
} from "../root-execution-queue.repository.js";
import type {
  EnqueueRootOutcome,
  RootExecutionQueueCounts,
  RunningRootPage,
} from "../root-queue-results.js";
import type { RootClaimEligibility } from "../root-claim.js";
import type { ChildExecutionQueueWatch } from "../child-queue-results.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { CountRow, dateOf, eligibleRootSql, rootOf } from "./sqlite-root-queue-rows.js";
import { savedRoot } from "./sqlite-root-queue-save.js";

/**
 * `RootExecutionQueueRepository` on the application's SQLite file (#1614): one row per accepted root. A claim reads the
 * longest-waiting `queued` row and marks it `running` for this instance in one `BEGIN IMMEDIATE` transaction, so of two
 * instances on one file exactly one claims a root; a business key is unique per tenant (a partial unique index) and decided
 * in the one transaction that saves the row. Times are the framework clock's milliseconds. Listed in
 * `@Application({ providers })`; needs the application's `SqliteDriver` storage. A root queued by another process wakes this
 * one's claimers through `watchQueued`, a poll of the file's `data_version`.
 */
@Injectable({ deps: [SqliteConnection, RUNTIME_CLOCK, ApplicationContext] })
export class SqliteRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;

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

  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    const now = this.clock.now().getTime();
    return stepOf(() =>
      this.connection.transaction(() => savedRoot(this.connection.database, root, now)),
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

  claimNextQueued(eligibility?: RootClaimEligibility): Promise<QueuedRootExecution | undefined> {
    const { database } = this.connection;
    const eligible = eligibleRootSql(eligibility);
    const at = this.clock.now().getTime();
    const { instanceId } = this.applicationContext;
    const claimed = this.connection.transaction((): QueuedRootExecution | undefined => {
      const row = database
        .prepare(
          `SELECT * FROM root_execution_queue WHERE status = ? AND erased = 0${eligible.sql}
           ORDER BY queued_at, execution_id LIMIT 1`,
        )
        .get(ExecutionRecordStatus.Queued, ...eligible.params);
      if (row === undefined) return undefined;
      const root = rootOf(row);
      database
        .prepare(
          `UPDATE root_execution_queue SET status = ?, instance_id = ?, claimed_at = ?
           WHERE tenant_id = ? AND execution_id = ?`,
        )
        .run(ExecutionRecordStatus.Running, instanceId, at, root.tenantId, root.executionId);
      return {
        ...root,
        status: ExecutionRecordStatus.Running,
        instanceId,
        claimedAt: new Date(at),
      };
    });
    return Promise.resolve(claimed);
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    const { changes } = this.connection.database
      .prepare(
        `UPDATE root_execution_queue SET status = ?, instance_id = NULL, claimed_at = NULL
         WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?`,
      )
      .run(
        ExecutionRecordStatus.Queued,
        tenantId,
        executionId,
        ExecutionRecordStatus.Running,
        claimedAt.getTime(),
      );
    return Promise.resolve(Number(changes) === 1);
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const { changes } = this.connection.database
      .prepare(
        `UPDATE root_execution_queue SET status = ?, ended_at = ?
         WHERE tenant_id = ? AND execution_id = ? AND status = ? AND instance_id = ?`,
      )
      .run(
        status,
        this.clock.now().getTime(),
        tenantId,
        executionId,
        ExecutionRecordStatus.Running,
        this.applicationContext.instanceId,
      );
    return Promise.resolve(Number(changes) === 1);
  }

  withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]> {
    const { database } = this.connection;
    const at = this.clock.now().getTime();
    return Promise.resolve(
      this.connection.transaction(() => {
        const rows = database
          .prepare(
            "SELECT * FROM root_execution_queue WHERE tenant_id = ? AND thread_id = ? AND status = ?",
          )
          .all(tenantId, threadId, ExecutionRecordStatus.Queued)
          .map(rootOf);
        for (const row of rows) this.#withdrawn(row, at);
        return rows;
      }),
    );
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    const at = this.clock.now().getTime();
    return Promise.resolve(
      this.connection.transaction(() => {
        const row = this.connection.database
          .prepare(
            "SELECT * FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ? AND status = ?",
          )
          .get(tenantId, executionId, ExecutionRecordStatus.Queued);
        if (row === undefined) return false;
        this.#withdrawn(rootOf(row), at);
        return true;
      }),
    );
  }

  /** A queued row removed — or, with a business key, kept `Cancelled` with no payload. */
  #withdrawn(root: QueuedRootExecution, at: number): void {
    const { database } = this.connection;
    if (root.idempotencyKeyDigest === undefined) {
      database
        .prepare("DELETE FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ?")
        .run(root.tenantId, root.executionId);
      return;
    }
    database
      .prepare(
        `UPDATE root_execution_queue SET status = ?, payload = NULL, ended_at = ?
         WHERE tenant_id = ? AND execution_id = ?`,
      )
      .run(ExecutionRecordStatus.Cancelled, at, root.tenantId, root.executionId);
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    const { database } = this.connection;
    return Promise.resolve(
      this.connection.transaction(() => {
        const queued = [experimentId, ExecutionRecordStatus.Queued] as const;
        const shadows = database
          .prepare(
            "DELETE FROM root_execution_queue WHERE experiment_id = ? AND status = ? AND is_shadow_dry_run = 1",
          )
          .run(...queued).changes;
        const pinned = database
          .prepare(
            "UPDATE root_execution_queue SET target_build_id = NULL WHERE experiment_id = ? AND status = ?",
          )
          .run(...queued).changes;
        return Number(shadows) + Number(pinned);
      }),
    );
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    const rows = this.connection.database
      .prepare(
        `SELECT * FROM root_execution_queue WHERE status = ? AND (tenant_id || char(0) || execution_id) > ?
         ORDER BY tenant_id, execution_id LIMIT ?`,
      )
      .all(ExecutionRecordStatus.Running, after ?? "", limit + 1)
      .map(rootOf);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return Promise.resolve({
      items,
      ...(rows.length > limit && last !== undefined
        ? { nextCursor: `${last.tenantId}\u0000${last.executionId}` }
        : {}),
    });
  }

  deleteExpiredBefore(cutoff: Date): Promise<number> {
    const at = cutoff.getTime();
    const { changes } = this.connection.database
      .prepare(
        `DELETE FROM root_execution_queue WHERE ended_at IS NOT NULL AND ended_at < ?
           AND (idempotency_key_digest IS NULL
                OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= ?))`,
      )
      .run(at, at);
    return Promise.resolve(Number(changes));
  }

  /** One aggregate over the claims index's `status` prefix: the queued and the running rows only. */
  countByStatus(): Promise<RootExecutionQueueCounts> {
    const { Queued, Running } = ExecutionRecordStatus;
    const row = this.connection.database
      .prepare(
        `SELECT COALESCE(SUM(status = ?), 0) AS queued, COALESCE(SUM(status = ?), 0) AS running,
                MIN(CASE WHEN status = ? THEN queued_at END) AS oldest
         FROM root_execution_queue WHERE status IN (?, ?)`,
      )
      .get(Queued, Running, Queued, Queued, Running);
    const { queued, running, oldest } = CountRow.parse(row);
    return Promise.resolve({ queued, running, oldestQueuedAt: dateOf(oldest) });
  }

  /** The wake-up of the file's other connections: `onQueued` is called within one poll when another process queued a root. */
  override async watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    const { openedWatch } = await lazyLoad(import("./sqlite-child-queue-watch.js"));
    return this.connection.serve(() => openedWatch(this.connection, onQueued, "root_execution_queue"));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037): a keyed row is tombstoned, any other deleted. */
  readonly eraseData = erasingOn(() => this.connection, ROOT_EXECUTION_QUEUE_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteRootExecutionQueueRepository);
