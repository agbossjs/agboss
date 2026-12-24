import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  MigrationSafety,
  type MigrationStepInfo,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "./storage-driver.js";
import { lazyLoad } from "../infrastructure/clock.js";
import {
  MIGRATED_FROM,
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../infrastructure/sqlite/sqlite-schema-version.js";
import { BASELINE_TABLES } from "../infrastructure/sqlite/sqlite-baseline-schema.js";

/**
 * What a SQLite file's schema is (#1624): read-only, never creating the file or a table. A file stamped
 * from `MIGRATED_FROM` on is migrated by the open of this build — which stamps it above what the previous build opens, so
 * its step is `stop-required` for the readers of that build. Counts the leases not yet expired, and no instance:
 * a SQLite file is one process's.
 */

/** The step the open of a `MIGRATED_FROM` file applies (#1529). */
const PENDING_STEER: MigrationStepInfo = {
  version: MIGRATED_FROM + 1,
  name: "tree-fences-pending-steer",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: SQLITE_SCHEMA_VERSION,
};

/** The step that adds the durable queue of roots (#1614): a table an older build does not read. */
const ROOT_QUEUE: MigrationStepInfo = {
  version: 109,
  name: "root-execution-queue",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: SQLITE_SCHEMA_VERSION,
};

/**
 * The step that keeps the trees' ends (#1689): a collected tree's last token and its collected fence row. Stop-required: an
 * older build would ignore them and take a collected tree again at token 1, so it refuses the file once it is applied.
 */
const TREE_ENDS: MigrationStepInfo = {
  version: 110,
  name: "tree-ends-fence-gc",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: SQLITE_SCHEMA_VERSION,
};

/** Every step the open of a migrated file may apply, in order: one for each stamp above `MIGRATED_FROM`. */
const STEPS: readonly MigrationStepInfo[] = [PENDING_STEER, ROOT_QUEUE, TREE_ENDS];

/**
 * The leases of the file their holder has not released: what a migration that stops the readers waits for. SQLite
 * carries no clock of its own (time comes only from the framework's, #265), so a lease that ran out and was never
 * released counts too: the count never says "none" while one may live (`--allow-live-leases` passes it).
 */
function liveLeasesOf(database: DatabaseSync): number {
  const table = database
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'execution_leases'",
    )
    .get();
  if (table === undefined) return 0;
  const row = database
    .prepare("SELECT COUNT(*) AS live FROM execution_leases WHERE released = 0")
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
  if (applied >= MIGRATED_FROM)
    return { rollout: "stop-required", pending: STEPS.filter((step) => step.version > applied) };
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

/** The report of the file at `path`, opened read-only with `Database` and closed after. */
function reportOfFile(Database: typeof DatabaseSync, path: string): StorageSchemaReport {
  const database = new Database(path, { readOnly: true });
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

/** The report of the file at `path`: a file that is not there, or an in-memory one, is `uninitialized`. */
export async function inspectedSqliteSchema(path: unknown): Promise<StorageSchemaReport> {
  if (typeof path !== "string" || path === ":memory:" || !existsSync(path))
    return reportOf(path, {
      appliedVersion: 0,
      pending: [],
      rollout: "uninitialized",
      liveLeases: 0,
    });
  // loaded on use: the root entry loads no SQLite (#195)
  const { DatabaseSync: Database } = await lazyLoad(import("node:sqlite"));
  return reportOfFile(Database, path);
}
