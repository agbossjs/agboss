import { usd } from "../units/index.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { migrateTurnDatabase, openTurnDatabase, placeholders, toTurn } from "./schema.js";
import { buildMethods } from "./builds.js";
import { originalsMethods } from "./originals.js";
import { pauseAnswerWrites } from "./pause-answer-writes.js";
import { interruptibleWrites, turnWrites } from "./writes.js";
import { sqliteStatusLog, type StatusLog } from "./status-log.js";
import { idleThreadMethods, type ServedStatements } from "./idle-threads.js";
import { memoryMethods } from "./summaries.js";
import { threadMethods, type ThreadIds } from "./threads.js";
import type { Turn, TurnStore, VersionScore } from "./types.js";

const SummaryRow = z.object({
  prompt_version: z.string(),
  turns: z.number(),
  scored: z.number(),
  mean_score: z.number().nullable(),
  cost_usd: z.number(),
});

function toVersionScore(row: unknown): VersionScore {
  const r = SummaryRow.parse(row);
  return {
    promptVersion: r.prompt_version,
    turns: r.turns,
    scored: r.scored,
    meanScore: r.mean_score,
    costUsd: usd(r.cost_usd),
  };
}

/** The current time (the application's clock, given by the caller). */
type Now = () => Date;
export type { ThreadIds } from "./threads.js";

/** Random thread ids: a store made without an application. */
const RANDOM_THREAD_IDS: ThreadIds = { newThreadId: randomUUID };
type Rows = (sql: string, ...params: SQLInputValue[]) => Turn[];

function turnReads(rows: Rows): Pick<TurnStore, "lastTurns" | "byIds" | "byVersion" | "unscored"> {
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
    byVersion: (bundle, version, limit) =>
      Promise.resolve(
        rows(
          `SELECT * FROM terns WHERE bundle = ? AND prompt_version = ? AND replay_of IS NULL
           AND status != 'running'
           ORDER BY rowid LIMIT ?`,
          bundle,
          version,
          limit,
        ),
      ),
    unscored: (bundle, version, limit) =>
      Promise.resolve(
        rows(
          `SELECT t.* FROM terns t WHERE t.bundle = ? AND (? IS NULL OR t.prompt_version = ?)
           AND t.status = 'answered' AND NOT EXISTS (SELECT 1 FROM scores s WHERE s.tern_id = t.id)
           ORDER BY t.rowid LIMIT ?`,
          bundle,
          version ?? null,
          version ?? null,
          limit,
        ),
      ),
  };
}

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

const SUMMARY = `SELECT t.prompt_version, COUNT(DISTINCT t.id) AS turns, COUNT(s.score) AS scored,
    AVG(s.score) AS mean_score,
    (SELECT SUM(cost_usd) FROM terns x WHERE x.bundle = t.bundle AND x.prompt_version = t.prompt_version
      AND x.status != 'running') AS cost_usd
  FROM terns t LEFT JOIN scores s ON s.tern_id = t.id
  WHERE t.bundle = ? AND t.status != 'running' GROUP BY t.prompt_version ORDER BY MIN(t.rowid)`;

function scoreMethods(
  db: DatabaseSync,
  now: Now,
): Pick<TurnStore, "saveScore" | "meanScore" | "summary"> {
  return {
    saveScore: (turnId, judge, score) => {
      db.prepare("INSERT INTO scores VALUES (?, ?, ?, ?)").run(
        turnId,
        judge,
        score,
        now().toISOString(),
      );
      return Promise.resolve();
    },
    meanScore: (turnIds) => {
      const sql = `SELECT AVG(score) AS mean FROM scores WHERE tern_id IN (${placeholders(turnIds.length)})`;
      const row = z.object({ mean: z.number().nullable() }).parse(db.prepare(sql).get(...turnIds));
      return Promise.resolve(row.mean);
    },
    summary: (bundle) => Promise.resolve(db.prepare(SUMMARY).all(bundle).map(toVersionScore)),
  };
}

/** Turns in SQLite (built-in `node:sqlite`) on a file of their own. `:memory:` for tests. */
export function createSqliteTurnStore(
  path: string,
  now: Now,
  threadIds: ThreadIds = RANDOM_THREAD_IDS,
  log?: StatusLog,
): TurnStore {
  return turnStoreOn(openTurnDatabase(path), now, threadIds, log);
}

/**
 * Turns on an open database — a connection other stores share (#265): its tables migrated first.
 * `close` closes that connection.
 */
export function sharedTurnStore(
  db: DatabaseSync,
  now: Now,
  threadIds: ThreadIds = RANDOM_THREAD_IDS,
  options: { readonly log?: StatusLog; readonly served?: ServedStatements } = {},
): TurnStore {
  migrateTurnDatabase(db);
  return turnStoreOn(db, now, threadIds, options.log, options.served);
}

function turnStoreOn(
  db: DatabaseSync,
  now: Now,
  threadIds: ThreadIds,
  log: StatusLog = sqliteStatusLog(db),
  served?: ServedStatements,
): TurnStore {
  const rows: Rows = (sql, ...params) =>
    db
      .prepare(sql)
      .all(...params)
      .map(toTurn);
  return {
    ...threadMethods(db, now, threadIds),
    ...turnWrites(db, now, log),
    ...interruptibleWrites(db, now, log),
    ...pauseAnswerWrites(db),
    ...turnReads(rows),
    ...statusReads(rows),
    ...scoreMethods(db, now),
    ...memoryMethods(db, now),
    ...originalsMethods(db),
    ...buildMethods(db, now),
    ...idleThreadMethods(db, log, served),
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
