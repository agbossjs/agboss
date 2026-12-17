import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  MigrationSafety,
  type MigrationStepInfo,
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

/** The leases of the file that have not run out: what a migration that stops the readers waits for. */
function liveLeasesOf(database: DatabaseSync, now: Date): number {
  const table = database
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'execution_leases'",
    )
    .get();
  if (table === undefined) return 0;
  const row = database
    .prepare("SELECT COUNT(*) AS live FROM execution_leases WHERE expires_at > ? AND released = 0")
    .get(now.getTime());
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

const reportOf = (
  target: string,
  seen: {
    readonly applied: number;
    readonly pending: readonly MigrationStepInfo[];
    readonly rollout: StorageSchemaReport["rollout"];
    readonly liveLeases: number;
  },
): StorageSchemaReport => ({
  backend: "sqlite",
  target,
  appliedVersion: seen.applied,
  expectedVersion: SQLITE_SCHEMA_VERSION,
  applied: [],
  pending: seen.pending,
  liveLeases: seen.liveLeases,
  liveInstances: 0,
  rollout: seen.rollout,
});

/** The report of the file at `path`. */
export function inspectedSqliteSchema(path: unknown, now = new Date()): StorageSchemaReport {
  const target = `sqlite (${typeof path === "string" ? path : "in-memory"})`;
  const none = { applied: 0, pending: [], liveLeases: 0 };
  if (typeof path !== "string" || path === ":memory:" || !existsSync(path))
    return reportOf(target, { ...none, rollout: "uninitialized" });
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const applied = stampOf(database);
    const liveLeases = liveLeasesOf(database, now);
    if (applied === SQLITE_SCHEMA_VERSION)
      return reportOf(target, { applied, pending: [], liveLeases, rollout: "current" });
    if (applied > SQLITE_SCHEMA_VERSION)
      return reportOf(target, { applied, pending: [], liveLeases, rollout: "too-new" });
    if (applied === MIGRATED_FROM)
      return reportOf(target, {
        applied,
        pending: [PENDING_STEER],
        liveLeases,
        rollout: "stop-required",
      });
    const isEmpty = applied === 0 && !holdsBaselineTables(database);
    return reportOf(target, {
      applied,
      pending: [],
      liveLeases,
      rollout: isEmpty ? "uninitialized" : "incompatible",
    });
  } finally {
    database.close();
  }
}
