import { usd } from "../units/index.js";
import { STATUS_TRANSITIONS_SCHEMA } from "./status-transition-schema.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { idsOfColumns, parsedStoredJson, readStoredRow } from "../core/stored-json.js";
import { BUILD_TABLES } from "./builds.js";
import { ACTOR_TABLES_SCHEMA, TURN_ACTOR_TRIGGERS } from "../core/actors/sqlite-actors.js";
import type { OpenRoot } from "./open-roots.js";
import { TURN_STATUSES, type Turn } from "./types.js";

/** A record of a root that is not over: the condition of their partial index, which a read must name word for word. */
export const IS_OPEN_ROOT = `run_id IS NOT NULL AND status IN ('queued', 'running', 'paused')`;

/**
 * The Turn tables of the 0.1.1 baseline (#1321c): the sixteen migrations of 0.1.0 squashed into the
 * schema they ended in, every statement `IF NOT EXISTS` (idempotent, keyed by the file's shape).
 * `PRAGMA user_version` = how many are applied; a release that changes a table appends one. 0.1.0
 * has no users: a file it wrote is not migrated.
 */
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS threads (id TEXT NOT NULL, bundle TEXT NOT NULL, created_at TEXT NOT NULL,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     last_active_at TEXT NOT NULL, is_swept INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, id));
   CREATE INDEX IF NOT EXISTS threads_idle ON threads(bundle, last_active_at);
   CREATE TABLE IF NOT EXISTS thread_owners (tenant_id TEXT NOT NULL, thread_id TEXT NOT NULL,
     owner TEXT NOT NULL, PRIMARY KEY (tenant_id, thread_id),
     FOREIGN KEY (tenant_id, thread_id) REFERENCES threads(tenant_id, id));
   CREATE TABLE IF NOT EXISTS terns (
     id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bundle TEXT NOT NULL,
     created_at TEXT NOT NULL, task TEXT NOT NULL, replyWith TEXT NOT NULL, status TEXT NOT NULL,
     stop_reason TEXT NOT NULL, route TEXT NOT NULL, steps TEXT NOT NULL, cost_usd REAL NOT NULL,
     prompt_version TEXT NOT NULL, model_version TEXT NOT NULL, replay_of TEXT,
     config_version TEXT, config_hash TEXT, run_id TEXT, tenant_id TEXT NOT NULL DEFAULT 'default',
     FOREIGN KEY (tenant_id, thread_id) REFERENCES threads(tenant_id, id));
   CREATE INDEX IF NOT EXISTS terns_thread ON terns(tenant_id, thread_id);
   CREATE INDEX IF NOT EXISTS terns_version ON terns(bundle, prompt_version);
   CREATE INDEX IF NOT EXISTS terns_status ON terns(status);
   CREATE INDEX IF NOT EXISTS terns_run ON terns(tenant_id, run_id);
   CREATE TABLE IF NOT EXISTS summaries (
     id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default', thread_id TEXT NOT NULL,
     bundle TEXT NOT NULL, from_tern TEXT NOT NULL, to_tern TEXT NOT NULL,
     from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, turns INTEGER NOT NULL, text TEXT NOT NULL,
     cost_usd REAL NOT NULL, created_at TEXT NOT NULL, compaction TEXT NOT NULL DEFAULT '',
     FOREIGN KEY (tenant_id, thread_id) REFERENCES threads(tenant_id, id));
   CREATE INDEX IF NOT EXISTS summaries_thread ON summaries(tenant_id, thread_id, to_seq);
   CREATE INDEX IF NOT EXISTS summaries_compaction ON summaries(tenant_id, thread_id, compaction, to_seq);
   CREATE TABLE IF NOT EXISTS pause_answers (tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
     step_key TEXT NOT NULL, asked_at TEXT NOT NULL, record TEXT NOT NULL,
     PRIMARY KEY (tenant_id, root_execution_id, step_key));
   CREATE INDEX IF NOT EXISTS pause_answers_by_root ON pause_answers(tenant_id, root_execution_id);
   ${STATUS_TRANSITIONS_SCHEMA}`,
  // #1465: the build store — snapshots, builds with their rank, liveness, the identity each root rests under
  BUILD_TABLES,
  // #1471: the actor index of the two tables above that name actors, and the triggers that keep it
  `${ACTOR_TABLES_SCHEMA}\n${TURN_ACTOR_TRIGGERS}`,
  // #1614: which liveness rows are workers (an `Api` instance's is not); a row written before it is one
  `ALTER TABLE agboss_build_instances ADD COLUMN is_worker INTEGER NOT NULL DEFAULT 1;`,
  // #786: the running roots an autoscaler counts every few seconds, found without the ended ones beside them
  `CREATE INDEX IF NOT EXISTS terns_running_roots_idx ON terns(tenant_id, run_id)
     WHERE status = 'running' AND run_id IS NOT NULL;`,
  // #1665: which of the workers are canaries, and the profiles each cannot run; a row written before it is a primary's that says of none
  `ALTER TABLE agboss_build_instances ADD COLUMN is_canary INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE agboss_build_instances ADD COLUMN unavailable_profiles TEXT NOT NULL DEFAULT '[]';`,
  // #1609: the roots of a thread that are not over, found by its controls without the ended ones beside them
  `CREATE INDEX IF NOT EXISTS terns_open_roots_idx ON terns(tenant_id, thread_id) WHERE ${IS_OPEN_ROOT};`,
];

const TurnRow = z.object({
  id: z.string(),
  run_id: z.string().nullable(),
  thread_id: z.string(),
  tenant_id: z.string(),
  bundle: z.string(),
  created_at: z.string(),
  task: z.string(),
  replyWith: z.string(),
  status: z.enum(TURN_STATUSES),
  stop_reason: z.string(),
  route: z.string(),
  steps: z.string(),
  cost_usd: z.number(),
  prompt_version: z.string(),
  model_version: z.string(),
  replay_of: z.string().nullable(),
  config_version: z.string().nullable(),
  config_hash: z.string().nullable(),
});

/** The columns of a root that is not over: none of them holds a text of the run. */
const OpenRootRow = TurnRow.pick({
  id: true,
  thread_id: true,
  tenant_id: true,
  bundle: true,
  config_version: true,
}).extend({ run_id: z.string(), status: z.enum(["queued", "running", "paused"]) });

const Route = z.array(z.string());
const Steps = z.array(z.object({ agent: z.string(), content: z.string() }));

/**
 * Free text — a task, an answer, a summary — as its column keeps it (#521): JSON text, where a NUL
 * character is the escape `\u0000`, since node:sqlite reads a TEXT value only up to a NUL.
 */
export const storedTextOf = (text: string): string => JSON.stringify(text);

/** The ids of the row a text is read from, named by an unreadable refusal (never the text). */
type StoredIds = Readonly<Record<string, string | undefined>>;

/** The free text a column keeps (`storedTextOf`). */
export const textOf = (stored: string, what: string, ids: StoredIds): string =>
  parsedStoredJson({ what, text: stored, ids, schema: z.string() });

/** A database row → a typed Turn; rows are validated, never trusted. */
export function toTurn(row: unknown): Turn {
  const r = readStoredRow({
    what: "turn",
    row,
    schema: TurnRow,
    ids: (columns) => idsOfColumns(columns, { turnId: "id", runId: "run_id" }),
  });
  const ids = { turnId: r.id, runId: r.run_id ?? undefined };
  return {
    id: r.id,
    runId: r.run_id,
    threadId: r.thread_id,
    tenantId: r.tenant_id,
    workflow: r.bundle,
    createdAt: r.created_at,
    task: textOf(r.task, "turn task", ids),
    replyWith: textOf(r.replyWith, "turn answer", ids),
    status: r.status,
    stopReason: textOf(r.stop_reason, "turn stop reason", ids),
    route: parsedStoredJson({ what: "turn route", text: r.route, ids, schema: Route }),
    steps: parsedStoredJson({ what: "turn steps", text: r.steps, ids, schema: Steps }),
    costUsd: usd(r.cost_usd),
    promptVersion: r.prompt_version,
    modelVersion: r.model_version,
    replayOf: r.replay_of,
    configVersion: r.config_version,
    configHash: r.config_hash,
  };
}

/** A row of `OpenRootRow`'s columns → a root that is not over. */
export function toOpenRoot(row: unknown): OpenRoot {
  const r = readStoredRow({
    what: "open root",
    row,
    schema: OpenRootRow,
    ids: (columns) => idsOfColumns(columns, { turnId: "id", runId: "run_id" }),
  });
  return {
    id: r.id,
    runId: r.run_id,
    threadId: r.thread_id,
    tenantId: r.tenant_id,
    workflow: r.bundle,
    status: r.status,
    configVersion: r.config_version,
  };
}

/** Whether the connection checks foreign keys (`PRAGMA foreign_keys`). */
const checksForeignKeys = (db: DatabaseSync): boolean =>
  z.object({ foreign_keys: z.number() }).parse(db.prepare("PRAGMA foreign_keys").get())
    .foreign_keys === 1;

/** The `user_version` of a file whose Turn tables are this build's. */
export const TURN_SCHEMA_VERSION = MIGRATIONS.length;

/**
 * The migrations not yet applied, in one `BEGIN IMMEDIATE` transaction (two connections may open
 * one file). Foreign keys are off while a migration rebuilds tables (SQLite's own procedure; the
 * pragma does nothing inside a transaction) and checked before they are on again.
 */
function migrate(db: DatabaseSync): void {
  const restore = checksForeignKeys(db);
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    migrateInTransaction(db);
    const broken = db.prepare("PRAGMA foreign_key_check").all();
    if (broken.length > 0)
      throw new Error(`migration left ${String(broken.length)} broken references`);
  } finally {
    if (restore) db.exec("PRAGMA foreign_keys = ON");
  }
}

/** How many of the migrations the file has. */
const appliedOf = (db: DatabaseSync): number =>
  z.object({ user_version: z.number() }).parse(db.prepare("PRAGMA user_version").get())
    .user_version;

/** Whether the file has Turn tables of an older build: false when it has none yet, since the first store that opens makes them. */
export const hasPendingTurnMigration = (db: DatabaseSync): boolean => {
  const applied = appliedOf(db);
  return applied > 0 && applied < MIGRATIONS.length;
};

function migrateInTransaction(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const applied = appliedOf(db);
    MIGRATIONS.slice(applied).forEach((sql, offset) => {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${String(applied + offset + 1)}`);
    });
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Migrates the Turn tables of an open database (a connection shared with other stores, #265). */
export const migrateTurnDatabase = (db: DatabaseSync): void => {
  migrate(db);
};

/**
 * Opens (creating directories) and migrates the database. `node:sqlite` is loaded here, on first
 * use, so importing `@agboss/core` never loads it (#195).
 */
export function openTurnDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite");
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

export const placeholders = (count: number): string =>
  Array.from({ length: count }, () => "?").join(",");
