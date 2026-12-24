import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { BASELINE_TABLES } from "./sqlite-baseline-schema.js";

/**
 * The schema version of a SQLite file (#1104), kept in the table `agboss_schema` — not in
 * `PRAGMA user_version`, which the turn store already counts its own migrations in on this very file
 * (`src/turns/schema.ts`). `102` is the 0.1.2 baseline (`100` was 0.1.1's, #1321c; #1336 moved the trees' marks onto their own
 * table `agboss_tree_fences`; #1030 changed `execution_history` in place, so the stamp moved once, `101` → `102`; #865 added `execution_history.payload_compacted`, `102` → `103`; #1471 added the keys of `agboss_tree_fences`, the erasure tables and the keys of the fenced effects and outbound calls, `103` → `104`; #1471 added `execution_ids.root_execution_id`, `104` → `105`; #1471 let an erasure be cancelled in phase 1, so the active-job index leaves a cancelled job out, `105` → `106`; #1471 added the actor index, the actor rewrites and the sealed actor id of an erasure job, `106` → `107`, the released 0.1.2 baseline; #1529 added `agboss_tree_fences.pending_steer`, `107` → `108` — the first stamp a file is migrated to, `MIGRATED_FROM`; #1614 added `root_execution_queue`, `108` → `109`; #1617 added the column `agboss_schema.min_reader_version`, `109` → `110`, the first file an `N-1` build reads): the whole schema in one place
 * (`sqlite-baseline-schema.ts`). It is above every number a 0.1.0 or development build ever wrote
 * (`1`, then `2` from #1117; `0` is "no stamp"), so no older stamp can pass for it. Only a file
 * with no table of the baseline is stamped; a 0.1.0 or development file (any older stamp, or
 * tables without one) is refused, never read or migrated — it must be recreated. A build opening a
 * file stamped above its own refuses it (`StoreError.SchemaTooNew`) before it writes a row, unless the file's
 * `min_reader_version` is at most this build's: an online-safe step of a later build only added what this one does
 * not read, so it opens the file as it is, writing no stamp (#1617, ADR-0044) — the refusal the PostgreSQL store makes with its own `PostgresSchemaTooNewError` (it takes this
 * variant when that store is ported to 0.1.1).
 */
export const SQLITE_SCHEMA_VERSION = 110;

/**
 * The oldest build that may read a file this build stamps (#1617): the stamp `110` only adds the column of this
 * number, which a `109` build never reads. A later online-safe step stamps its own version and keeps this number
 * while a build at it still reads the file correctly; a step that does not raises it to its own version.
 */
export const SQLITE_MIN_READER_VERSION = 109;

/**
 * The stamp of the released 0.1.2 baseline (#1529): a file at it is migrated, not refused — its stamp moves
 * to `SQLITE_SCHEMA_VERSION` in the stamp's own transaction and the baseline's shape-keyed steps add what
 * it lacks (`pending_steer`), so a crash between the two is finished by the next open. Any older stamp is
 * a development build's and still refused.
 */
export const MIGRATED_FROM = 107;

/**
 * The file was migrated by a newer build of `@agboss/core` than the one running: an application
 * rolled back over a migrated file. Deploy the newer build again — a migration is never rolled back.
 * A `StoreError.SchemaTooNew`: the versions are its `applied` and `expected`.
 */
function schemaTooNew(applied: number, expected: number): StoreError.SchemaTooNew {
  return StoreError.of(StoreErrorKind.SchemaTooNew, {
    message: `the SQLite file is at schema version ${String(applied)}, newer than this build's ${String(expected)}: a newer @agboss/core migrated it — deploy that version, a migration is not rolled back`,
    applied,
    expected,
    store: "sqlite",
  });
}

export const SCHEMA_TABLE = "agboss_schema";

const STAMP_TABLE = `CREATE TABLE IF NOT EXISTS ${SCHEMA_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL DEFAULT ${String(SQLITE_MIN_READER_VERSION)});`;

const VersionRow = z.looseObject({ version: z.number() });
const MinReaderRow = z.looseObject({ min_reader_version: z.number() });

/** The stamp of the file: 0 when it has none (a 0.1.0 file, or a new one — told apart by its tables). */
export function stampOf(database: DatabaseSync): number {
  const table = database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(SCHEMA_TABLE);
  if (table === undefined) return 0;
  const row = database.prepare(`SELECT version FROM ${SCHEMA_TABLE} WHERE id = 1`).get();
  return row === undefined ? 0 : VersionRow.parse(row).version;
}

const hasMinReaderColumn = (database: DatabaseSync): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM pragma_table_info('${SCHEMA_TABLE}') WHERE name = 'min_reader_version'`,
    )
    .get() !== undefined;

/**
 * The oldest build that reads the file: its column `min_reader_version`, or — in a file of a build before `110`, which
 * had no such column — the file's own stamp, since every such build refuses a stamp above its own.
 */
export function minReaderOf(database: DatabaseSync): number {
  if (!hasMinReaderColumn(database)) return stampOf(database);
  const row = database.prepare(`SELECT min_reader_version FROM ${SCHEMA_TABLE} WHERE id = 1`).get();
  return MinReaderRow.parse(row).min_reader_version;
}

/**
 * Whether the file needs no stamp: it is this build's version, or a newer one this build reads as it is (its
 * `min_reader_version` at most this build's). A newer one it does not read is refused, with the versions.
 */
function isCurrent(database: DatabaseSync, applied: number): boolean {
  if (applied < SQLITE_SCHEMA_VERSION) return false;
  if (minReaderOf(database) > SQLITE_SCHEMA_VERSION)
    throw schemaTooNew(applied, SQLITE_SCHEMA_VERSION);
  return true;
}

const LiveRow = z.object({ count: z.number(), until: z.number().nullable() });

/** The leases of a file that may still have a holder: how many, and when the last of them ends (ms; 0 when none is live). */
export interface LiveLeases {
  readonly count: number;
  readonly until: number;
}

/**
 * The leases live at `now`: not released and not run out, as `acquire` reads them (`expires_at > now`). SQLite carries no clock of
 * its own, so the time is the caller's: the one the SQLite stores write their expiries by (`StoreClock`), the host's in production.
 */
export function liveLeasesOf(database: DatabaseSync, now: Date): LiveLeases {
  const table = database
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'execution_leases'",
    )
    .get();
  if (table === undefined) return { count: 0, until: 0 };
  const { count, until } = LiveRow.parse(
    database
      .prepare(
        "SELECT COUNT(*) AS count, MAX(expires_at) AS until FROM execution_leases WHERE released = 0 AND expires_at > ?",
      )
      .get(now.getTime()),
  );
  return { count, until: until ?? 0 };
}

/**
 * The live leases that keep this build from migrating the file: none for a file whose builds read what this one stamps
 * (ADR-0044), a new one or one already migrated.
 */
export function blockingLeasesOf(database: DatabaseSync, now: Date): LiveLeases {
  return isStopRequired(stampOf(database)) ? liveLeasesOf(database, now) : { count: 0, until: 0 };
}

/** The refusal of the first open of a file whose builds do not read what this one stamps, while one of them runs. */
function assertNoLiveLeases(database: DatabaseSync, now: Date): void {
  const { count } = liveLeasesOf(database, now);
  if (count === 0) return;
  throw StoreError.of(StoreErrorKind.LiveLeases, {
    message: `the SQLite file was written by an older @agboss/core and holds ${String(count)} live execution lease${count === 1 ? "" : "s"}: an instance of that version still runs, stop every one of them and start again`,
  });
}

/** The refusal of a file that predates the 0.1.2 baseline: no stamp, or an older one, beside tables. Names no value of the file. */
function predatesBaseline(): StoreError.SchemaMissing {
  return StoreError.of(StoreErrorKind.SchemaMissing, {
    message:
      "the SQLite file predates the 0.1.2 schema (it is not stamped as the 0.1.2 baseline): it is not read or migrated — recreate the file",
  });
}

/** Whether the file already holds a table of the baseline. */
export function holdsAgbossTables(database: DatabaseSync): boolean {
  const names = BASELINE_TABLES;
  const found = database
    .prepare(
      `SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => "?").join(",")}) LIMIT 1`,
    )
    .get(...names);
  return found !== undefined;
}

/**
 * At open: a file of a newer version is refused, and so is every file that predates this baseline
 * (an older stamp, or agboss tables with no stamp — fail-closed, `StoreError.SchemaMissing`); a
 * file with no table of the baseline is new and is stamped with this build's. A current file is
 * only read (no write lock), and the database is closed when it is refused; the stamp is set inside
 * `BEGIN IMMEDIATE` after reading again, so two builds racing neither lower a stamp nor miss a newer
 * one. The stamp comes before the baseline DDL, which is keyed by the file's shape, never by the
 * stamp, so a crash between them is finished by the next open. A file of a build that does not read what this one stamps
 * is `stop-required` (ADR-0044): `StoreError.LiveLeases` while a lease in it is live, unless `allowLiveLeases`.
 */
export function checkedSchemaVersion(database: DatabaseSync, options: MigratedOpen): void {
  try {
    stampedOrRefused(database, options);
  } catch (error) {
    database.close();
    throw error;
  }
}

/** How a file is opened that a migration may change. */
export interface MigratedOpen {
  /** The time a lease in the file is live by: the stores' own. */
  readonly now: Date;
  /** `agboss db migrate --allow-live-leases`: the operator knows that no older process runs. Never an application's own open. */
  readonly allowLiveLeases?: boolean | undefined;
}

function stampedOrRefused(database: DatabaseSync, options: MigratedOpen): void {
  if (isCurrent(database, stampOf(database))) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    const applied = stampOf(database);
    if (!isCurrent(database, applied)) {
      if (isStopRequired(applied) && options.allowLiveLeases !== true)
        assertNoLiveLeases(database, options.now);
      stamped(database, applied);
    }
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

/** A migrated file whose own builds are below the min reader it gets: they stop before it is migrated (ADR-0044). */
const isStopRequired = (applied: number): boolean =>
  applied >= MIGRATED_FROM && applied < SQLITE_MIN_READER_VERSION;

/** The stamp of a file below this build's: refused when it predates the baseline, else the column and the stamp written. */
function stamped(database: DatabaseSync, applied: number): void {
  const isMigrated = applied >= MIGRATED_FROM;
  if (!isMigrated && (applied !== 0 || holdsAgbossTables(database))) throw predatesBaseline();
  database.exec(STAMP_TABLE);
  if (!hasMinReaderColumn(database))
    database.exec(
      `ALTER TABLE ${SCHEMA_TABLE} ADD COLUMN min_reader_version INTEGER NOT NULL DEFAULT ${String(SQLITE_MIN_READER_VERSION)}`,
    );
  database
    .prepare(
      `INSERT OR REPLACE INTO ${SCHEMA_TABLE} (id, version, min_reader_version) VALUES (1, ?, ?)`,
    )
    .run(SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION);
}
