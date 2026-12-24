import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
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
  type QueuedRootsOfThread,
} from "../root-execution-queue.repository.js";
import type {
  EnqueueRootOutcome,
  RootExecutionQueueCounts,
  RunningRootPage,
} from "../root-queue-results.js";
import type { CodecBlocked, RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";
import type { ChildExecutionQueueWatch } from "../child-queue-results.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { eligibleRootSql, rootOf, unreadRootSql } from "./sqlite-root-queue-rows.js";
import { releasedKey, savedRoot } from "./sqlite-root-queue-save.js";
import { codecBlockedOf, countsOf, runningPageOf } from "./sqlite-root-queue-reads.js";
import { openOfThread, withdrawnOfThread, withdrawnRoot } from "./sqlite-root-queue-withdraw.js";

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

  claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
  ): Promise<QueuedRootExecution | undefined> {
    const { database } = this.connection;
    const eligible = eligibleRootSql(eligibility);
    const skipped = codecs === undefined ? undefined : unreadRootSql(codecs, "q");
    const at = this.clock.now().getTime();
    const { instanceId } = this.applicationContext;
    const claimed = this.connection.transaction((): QueuedRootExecution | undefined => {
      const row = database
        .prepare(
          `SELECT * FROM root_execution_queue q WHERE status = ? AND erased = 0${eligible.sql}${
            skipped === undefined ? "" : ` AND NOT ${skipped.sql}`
          } ORDER BY queued_at, execution_id LIMIT 1`,
        )
        .get(ExecutionRecordStatus.Queued, ...eligible.params, ...(skipped?.params ?? []));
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

  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return Promise.resolve(codecBlockedOf(this.connection.database, codecs, limit));
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return this.#updated(
      `UPDATE root_execution_queue SET status = ?, instance_id = NULL, claimed_at = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?`,
      [ExecutionRecordStatus.Queued, tenantId, executionId],
      [ExecutionRecordStatus.Running, claimedAt.getTime()],
    );
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#updated(
      `UPDATE root_execution_queue SET status = ?, ended_at = ?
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
      `UPDATE root_execution_queue SET status = ?, ended_at = ?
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

  withdrawQueuedByThread(roots: QueuedRootsOfThread): Promise<readonly QueuedRootExecution[]> {
    const at = this.clock.now().getTime();
    return Promise.resolve(withdrawnOfThread(this.connection, at, roots));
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
    return Promise.resolve(runningPageOf(this.connection.database, limit, after));
  }

  /** Rows of trees already erased go first, whatever the cutoff: an older release's erasure left them (`markedRootsErased`). */
  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const { markedRootsErased } = await lazyLoad(import("./sqlite-erase-marked.js"));
    const finished = await markedRootsErased({
      step: (batch) =>
        this.connection.serve(() =>
          this.connection.transaction(() => batch(this.connection.database)),
        ),
      scrub: this.scrubStorage,
    });
    // after an await the gate no longer covers this call: the removal is served again
    return finished + (await this.connection.serve(() => this.#expired(cutoff.getTime())));
  }

  #expired(at: number): number {
    const { changes } = this.connection.database
      .prepare(
        `DELETE FROM root_execution_queue WHERE ended_at IS NOT NULL AND ended_at < ?
           AND (idempotency_key_digest IS NULL
                OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= ?))`,
      )
      .run(at, at);
    return Number(changes);
  }

  /** One aggregate over the claims index's `status` prefix: the queued and the running rows only. */
  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(countsOf(this.connection.database));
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
