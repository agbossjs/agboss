import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { liveLeasesOf, liveLeasesRefusal } from "./sqlite-old-leases.js";
import { BASELINE_TABLES } from "./sqlite-baseline-schema.js";

/** The stamp of the experiments' tables (#1665): the one place its number is written. */
export const EXPERIMENTS_STAMP = 116;

/** The stamp of the effects' undo marks (#1621): derived from `EXPERIMENTS_STAMP`. */
export const EFFECT_UNDO_STAMP = EXPERIMENTS_STAMP + 1;

/** The stamp of the live fork's source link (#1621): derived from `EFFECT_UNDO_STAMP`. */
export const LIVE_FORK_STAMP = EFFECT_UNDO_STAMP + 1;

/** The stamp of the trees' begun undos and held stops on `agboss_tree_fences` (#1341): derived from `LIVE_FORK_STAMP`. */
export const TREE_FENCES_UNDOS_STAMP = LIVE_FORK_STAMP + 1;

/**
 * The schema version of a SQLite file (#1104), kept in the table `agboss_schema` — not in
 * `PRAGMA user_version`, which the turn store already counts its own migrations in on this very file
 * (`src/turns/schema.ts`). `102` is the 0.1.2 baseline (`100` was 0.1.1's, #1321c; #1336 moved the trees' marks onto their own
 * table `agboss_tree_fences`; #1030 changed `execution_history` in place, so the stamp moved once, `101` → `102`; #865 added `execution_history.payload_compacted`, `102` → `103`; #1471 added the keys of `agboss_tree_fences`, the erasure tables and the keys of the fenced effects and outbound calls, `103` → `104`; #1471 added `execution_ids.root_execution_id`, `104` → `105`; #1471 let an erasure be cancelled in phase 1, so the active-job index leaves a cancelled job out, `105` → `106`; #1471 added the actor index, the actor rewrites and the sealed actor id of an erasure job, `106` → `107`, the released 0.1.2 baseline; #1529 added `agboss_tree_fences.pending_steer`, `107` → `108` — the first stamp a file is migrated to, `MIGRATED_FROM`; #1614 added `root_execution_queue`, `108` → `109`; #1617 added the column `agboss_schema.min_reader_version`, `109` → `110`, the first file an `N-1` build reads; #1689 added the trees' ends (`execution_ids.ended_token`, `fence_collected`, `agboss_tree_fences.lease_ended_at` and its index), `110` → `111` — every older build refuses it, so none ignores a collected tree's last token once this build's GC can have run; #786 added `agboss_wake_refusals` and `agboss_tree_fences.hold_action_at`, `111` → `112`; #1843 added the indexes an outbound call is settled and watched by and the triggers of the operator who settled it, `112` → `113`, refused by every older build; #1616 added what the fair claims keep (`tenant_queue_state`, `queue_system_time`, `queue_waiting_shares`, `is_waiting`, `waiting_token` and `fair_charge` of both queues, the child queue's `tenant_weight`), `113` → `114`, refused by every older build; #1664 added the tables of the reflection rollups, `114` → `115`, refused by every older build; #1665 added the tables of the experiments and their sticky pins, `EXPERIMENTS_STAMP`, refused by every older build; #1621 added the marks of an effect's undo (`undo_state`, `undo_begun_by`, `relied_by` of the outbound calls and of the fenced effects), `EFFECT_UNDO_STAMP`, refused by every older build; #1621 added the source of a live fork (`agboss_tree_fences.forked_from` and its index), `LIVE_FORK_STAMP`, refused by every older build): the whole schema in one place
 * (`sqlite-baseline-schema.ts`). It is above every number a 0.1.0 or development build ever wrote
 * (`1`, then `2` from #1117; `0` is "no stamp"), so no older stamp can pass for it. Only a file
 * with no table of the baseline is stamped; a 0.1.0 or development file (any older stamp, or
 * tables without one) is refused, never read or migrated — it must be recreated. A build opening a
 * file stamped above its own refuses it (`StoreError.SchemaTooNew`) before it writes a row, unless the file's
 * `min_reader_version` is at most this build's: an online-safe step of a later build only added what this one does
 * not read, so it opens the file as it is, writing no stamp (#1617, ADR-0044) — the refusal the PostgreSQL store makes with its own `PostgresSchemaTooNewError` (it takes this
 * variant when that store is ported to 0.1.1).
 */
export const SQLITE_SCHEMA_VERSION = TREE_FENCES_UNDOS_STAMP;

/**
 * The oldest build that may read a file this build stamps (#1617). The stamp `111` keeps the trees' ends (#1689), which an older
 * build would ignore and take a collected tree again at token 1. The stamp `113` keeps who settled an outbound call and
 * why (#1843), which an older build's erasure would leave. The stamp `114` keeps what the fair claims need (#1616), which an older
 * build would ignore: it would claim past a tenant's cap and leave a stale wait or charge on a row. The stamp `115` adds the reflection rollups (#1664): an older build
 * would erase a person and leave the samples and the scores of its runs, and collect a fence row that still locates them.
 * The stamp of the experiments (#1665) adds their sticky pins, which name an owner and a thread: an older build's erasure would leave them.
 * The stamp `EFFECT_UNDO_STAMP` keeps which effect was undone and who relies on it (#1621), which an older build would not ask: it would give away what was undone, or undo what another execution relies on.
 * The stamp `LIVE_FORK_STAMP` keeps the source of a live fork (`agboss_tree_fences.forked_from`, #1621): an older build would collect the source's fence row and erase without following its live forks.
 * The current stamp keeps a tree's begun undos and held stop (`undos`, `is_held_stop`, #1341), which an older build would ignore: a stop could undo finished work or miss a held stop.
 * The step to `112` (#786) adds a table and a column a build at `111` neither reads nor misses, so it kept the number. A later online-safe step stamps its own version and keeps this
 * number while a build at it still reads the file correctly; a step that does not raises it to its own version.
 */
export const SQLITE_MIN_READER_VERSION = SQLITE_SCHEMA_VERSION;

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
export function isCurrent(database: DatabaseSync, applied: number): boolean {
  if (applied < SQLITE_SCHEMA_VERSION) return false;
  if (minReaderOf(database) > SQLITE_SCHEMA_VERSION)
    throw schemaTooNew(applied, SQLITE_SCHEMA_VERSION);
  return true;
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

/** Whether a file at the stamp is migrated from a build that does not read what this one stamps: its processes stop first (ADR-0044). */
export const isStopRequired = (applied: number): boolean =>
  applied >= MIGRATED_FROM && applied < SQLITE_MIN_READER_VERSION;

/** The refusal of a migration while an older build may still use the file. */
function assertNoLiveLeases(database: DatabaseSync, now: Date): void {
  const live = liveLeasesOf(database, now);
  if (live.count > 0) throw liveLeasesRefusal(live, now);
}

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
