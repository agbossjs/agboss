import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  MigrationSafety,
  type MigrationStepInfo,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "../../storage/storage-driver.js";
import { MIGRATED_FROM, SQLITE_SCHEMA_VERSION, stampOf } from "./sqlite-schema-version.js";
import { BASELINE_TABLES } from "./sqlite-baseline-schema.js";

/**
 * What a SQLite file's schema is (#1624): read-only, never creating the file or a table. A file stamped
 * `MIGRATED_FROM` is migrated by the open of this build — which stamps it above what the previous build opens, so
 * its step is `stop-required` for the readers of that build. Counts the leases not yet expired, and no instance:
 * a SQLite file is one process's.
 */

/** The step the open of a `MIGRATED_FROM` file applies (#1529). */
const PENDING_STEER: MigrationStepInfo = {
  version: SQLITE_SCHEMA_VERSION,
  name: "tree-fences-pending-steer",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: SQLITE_SCHEMA_VERSION,
};

/** The leases of the file that have not run out (the database's own clock): what a migration that stops the readers waits for. */
function liveLeasesOf(database: DatabaseSync): number {
  const table = database
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'execution_leases'",
    )
    .get();
  if (table === undefined) return 0;
  const row = database
    .prepare(
      "SELECT COUNT(*) AS live FROM execution_leases WHERE released = 0 AND expires_at > CAST(strftime('%s', 'now') AS INTEGER) * 1000",
    )
    .get();
  const live = (row as { readonly live?: unknown } | undefined)?.live;
  return typeof live === "number" ? live : 0;
}

/** Whether the file holds a table of the baseline (an agboss file with no stamp is a 0.1.0 or development one). */
const holdsBaselineTables = (database: DatabaseSync): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name IN (${BASELINE_TABLES.map(() => "?").join(",")}) LIMIT 1`,
    )
    .get(...BASELINE_TABLES) !== undefined;

/** Where a stamp stands against this build's: the rollout, and the steps that stand between. */
function standingOf(
  database: DatabaseSync,
  applied: number,
): { readonly rollout: SchemaRolloutState; readonly pending: readonly MigrationStepInfo[] } {
  if (applied === SQLITE_SCHEMA_VERSION) return { rollout: "current", pending: [] };
  if (applied > SQLITE_SCHEMA_VERSION) return { rollout: "too-new", pending: [] };
  if (applied === MIGRATED_FROM) return { rollout: "stop-required", pending: [PENDING_STEER] };
  const isNew = applied === 0 && !holdsBaselineTables(database);
  return { rollout: isNew ? "uninitialized" : "incompatible", pending: [] };
}

const reportOf = (
  path: unknown,
  seen: Pick<StorageSchemaReport, "appliedVersion" | "pending" | "rollout" | "liveLeases">,
): StorageSchemaReport => ({
  backend: "sqlite",
  target: `sqlite (${typeof path === "string" ? path : "in-memory"})`,
  expectedVersion: SQLITE_SCHEMA_VERSION,
  applied: [],
  liveInstances: 0,
  ...seen,
});

/** The report of the file at `path`: a file that is not there, or an in-memory one, is `uninitialized`. */
export function inspectedSqliteSchema(path: unknown): StorageSchemaReport {
  if (typeof path !== "string" || path === ":memory:" || !existsSync(path))
    return reportOf(path, {
      appliedVersion: 0,
      pending: [],
      rollout: "uninitialized",
      liveLeases: 0,
    });
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const appliedVersion = stampOf(database);
    return reportOf(path, {
      appliedVersion,
      liveLeases: liveLeasesOf(database),
      ...standingOf(database, appliedVersion),
    });
  } finally {
    database.close();
  }
}
