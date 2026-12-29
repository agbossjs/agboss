import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  migrateTurnDatabase,
  openTurnDatabase,
  IS_OPEN_ROOT,
  placeholders,
  toOpenRoot,
  toTurn,
} from "./schema.js";
import { buildMethods } from "./builds.js";
import { pauseAnswerWrites } from "./pause-answer-writes.js";
import { appendOnceWrites, endingWrites, turnWrites } from "./writes.js";
import { sqliteStatusLog, type StatusLog } from "./status-log.js";
import { idleThreadMethods, type ServedStatements } from "./idle-threads.js";
import type { QueuedSnapshots } from "./builds-snapshots.js";
import { memoryMethods } from "./summaries.js";
import { pruneMethods } from "./prune-turns.js";
import { threadMethods, type ThreadIds } from "./threads.js";
import type { StampFence } from "./build-types.js";
import type { ErasedWriteGuard, Turn, TurnStore } from "./types.js";

/** The current time (the application's clock, given by the caller). */
type Now = () => Date;
export type { ThreadIds } from "./threads.js";

/** A store with no queue beside it: no queued work names a snapshot. */
const NO_QUEUES: QueuedSnapshots = () => [];
/** A store with no fence rows beside it: no tree's erasure is visible to its writes. */
const NO_ERASURES: ErasedWriteGuard = () => undefined;

/** Random thread ids: a store made without an application. */
const RANDOM_THREAD_IDS: ThreadIds = { newThreadId: randomUUID };

type Rows = (sql: string, ...params: SQLInputValue[]) => Turn[];

function turnReads(rows: Rows): Pick<TurnStore, "lastTurns" | "byIds"> {
  return {
    lastTurns: (tenantId, threadId, limit) =>
      Promise.resolve(
        rows(
          `SELECT * FROM (SELECT rowid AS seq, * FROM terns WHERE tenant_id = ? AND thread_id = ?
           ORDER BY rowid DESC LIMIT ?) ORDER BY seq`,
          tenantId,
          threadId,
          limit,
        ),
      ),
    byIds: (ids) =>
      Promise.resolve(
        rows(
          `SELECT * FROM terns WHERE id IN (${placeholders(ids.length)}) ORDER BY rowid`,
          ...ids,
        ),
      ),
  };
}

/** The roots of a thread that are not over (#1609), on their own index: ended records and every text stay unread. */
const openRootReads = (db: DatabaseSync): Pick<TurnStore, "findOpenRootsByThread"> => ({
  findOpenRootsByThread: (tenantId, threadId) =>
    Promise.resolve(
      db
        .prepare(
          `SELECT id, run_id, thread_id, tenant_id, bundle, status, config_version FROM terns
           WHERE tenant_id = ? AND thread_id = ? AND ${IS_OPEN_ROOT} ORDER BY rowid`,
        )
        .all(tenantId, threadId)
        .map(toOpenRoot),
    ),
});

/**
 * Recovery's look-up (#265 S30): a page of the Turns with one status, oldest first; and a run's
 * latest Turn by its id (#808), however many later Turns its thread has.
 */
function statusReads(rows: Rows): Pick<TurnStore, "byStatus" | "findByTenantIdAndRunId"> {
  return {
    findByTenantIdAndRunId: (tenantId, runId) =>
      Promise.resolve(
        rows(
          `SELECT * FROM terns WHERE tenant_id = ? AND run_id = ? ORDER BY rowid DESC LIMIT 1`,
          tenantId,
          runId,
        ).at(0),
      ),
    byStatus: (status, limit, after) =>
      Promise.resolve(
        rows(
          `SELECT * FROM terns WHERE status = ?
           AND rowid > COALESCE((SELECT rowid FROM terns WHERE id = ?), 0) ORDER BY rowid LIMIT ?`,
          status,
          after ?? null,
          limit,
        ),
      ),
  };
}

/** Turns in SQLite (built-in `node:sqlite`) on a file of their own. `:memory:` for tests. */
export function createSqliteTurnStore(
  path: string,
  now: Now,
  threadIds: ThreadIds = RANDOM_THREAD_IDS,
  log?: StatusLog,
  refuseErased: ErasedWriteGuard = NO_ERASURES,
  queuedSnapshots?: QueuedSnapshots,
  fence?: StampFence,
): TurnStore {
  return turnStoreOn(openTurnDatabase(path), now, threadIds, {
    log,
    refuseErased,
    queuedSnapshots,
    fence,
  });
}

/**
 * Turns on an open database — a connection other stores share (#265): its tables migrated first.
 * `close` closes that connection.
 */
export function sharedTurnStore(
  db: DatabaseSync,
  now: Now,
  threadIds: ThreadIds = RANDOM_THREAD_IDS,
  options: StoreOptions = {},
): TurnStore {
  migrateTurnDatabase(db);
  return turnStoreOn(db, now, threadIds, options);
}

/**
 * What a Turn store is made with besides its database: its status log, its served statements, its erased check (#1614), what the
 * queues beside it name.
 */
interface StoreOptions {
  readonly log?: StatusLog | undefined;
  readonly served?: ServedStatements | undefined;
  readonly refuseErased?: ErasedWriteGuard | undefined;
  /** The lease check of a build's stamp (#1614). */
  readonly fence?: StampFence | undefined;
  readonly queuedSnapshots?: QueuedSnapshots | undefined;
}

function turnStoreOn(
  db: DatabaseSync,
  now: Now,
  threadIds: ThreadIds,
  options: StoreOptions,
): TurnStore {
  const { served, refuseErased = NO_ERASURES, queuedSnapshots = NO_QUEUES } = options;
  const log = options.log ?? sqliteStatusLog(db);
  const rows: Rows = (sql, ...params) =>
    db
      .prepare(sql)
      .all(...params)
      .map(toTurn);
  return {
    ...threadMethods(db, now, threadIds, refuseErased),
    ...turnWrites(db, now, log, refuseErased),
    ...appendOnceWrites(db, now, log, refuseErased),
    ...endingWrites(db, now, log),
    ...pauseAnswerWrites(db),
    ...turnReads(rows),
    ...openRootReads(db),
    ...statusReads(rows),
    ...memoryMethods(db, now, refuseErased),
    ...buildMethods(db, now, queuedSnapshots, { refuseErased, fence: options.fence }),
    ...idleThreadMethods(db, log, served),
    ...pruneMethods(db, log, served),
    onDatabase: (work) => work(db),
    statusHistory: (thread) => Promise.resolve(log.historyOf(thread)),
    forgetStatusHistory: (tenantId, threadId) => {
      log.forgotten({ tenantId, threadId });
      return Promise.resolve();
    },
    close: () => {
      db.close();
    },
  };
}
