import type { DataMap } from "../data-map.js";
import { PAUSED_EXECUTION_DATA_MAP } from "../store-data-maps.js";
import type { PausedExecution } from "../../app/paused-runs.js";
import { Clock } from "../clock.js";
import { PausedExecutionRepository } from "../paused-execution.repository.js";
import { SqlitePauseNoticeRows } from "./sqlite-pause-notice-rows.js";
import { SqlitePauseRows } from "./sqlite-pause-row-statements.js";
import { SqlitePauseScans } from "./sqlite-pause-scans.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { refusedIfGone } from "./sqlite-erasure-late.js";
import { SqlitePausedRunRows } from "./sqlite-paused-run-rows.js";

/**
 * The first layer of `SqlitePausedExecutionRepository`: the file's tables made and migrated, the
 * statements of each, and the paused runs. The pauses' changes and the notices are the layers above.
 */
export abstract class SqlitePausedRunRepository extends PausedExecutionRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = PAUSED_EXECUTION_DATA_MAP;

  protected readonly runs: SqlitePausedRunRows;
  protected readonly pauses: SqlitePauseRows;
  protected readonly notices: SqlitePauseNoticeRows;
  protected readonly scans: SqlitePauseScans;

  constructor(
    protected readonly connection: SqliteConnection,
    private readonly clock: Clock,
  ) {
    super();
    const { database } = connection;
    this.runs = new SqlitePausedRunRows(database);
    this.pauses = new SqlitePauseRows(database);
    this.notices = new SqlitePauseNoticeRows(database);
    this.scans = new SqlitePauseScans(database);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async findByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<PausedExecution | undefined> {
    return Promise.resolve(this.runs.find(tenantId, threadId));
  }

  async save(paused: PausedExecution): Promise<void> {
    const { tenantId, runId } = paused.run;
    this.connection.transaction(() => {
      // a worker that rests its tree after the tree was erased keeps nothing of it (#1471)
      const tree = { tenantId, rootExecutionId: runId };
      refusedIfGone(this.connection.database, tree, "savePausedRun");
      if (!this.runs.isLate(paused)) this.runs.save(paused, this.clock.now());
    });
    return Promise.resolve();
  }

  async deleteByTenantIdAndThreadId(tenantId: string, threadId: string): Promise<void> {
    this.runs.delete(tenantId, threadId);
    return Promise.resolve();
  }

  async deleteByTenantIdAndThreadIdAndRunId(
    tenantId: string,
    threadId: string,
    runId: string,
  ): Promise<void> {
    this.runs.deleteOfRun(tenantId, threadId, runId);
    return Promise.resolve();
  }
}
