import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { StorageSchemaReport } from "./storage-driver.js";
import { standingOf } from "./sqlite-schema-standing.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { unopenedFile } from "../infrastructure/sqlite/sqlite-read-only-refusals.js";
import {
  minReaderOf,
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../infrastructure/sqlite/sqlite-schema-version.js";

/**
 * What a SQLite file's schema is (#1624): read-only, never creating the file or a table. A file stamped
 * `MIGRATED_FROM` is migrated by the open of this build — which stamps it above what the previous build opens, so
 * its step is `stop-required` for the readers of that build. A file stamped above this build's is `current` when its
 * `min_reader_version` is at most this build's (it opens as it is, #1617), `too-new` otherwise. Counts the leases not yet expired, and no instance:
 * a SQLite file is one process's.
 */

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

const reportOf = (
  path: unknown,
  seen: Pick<
    StorageSchemaReport,
    "appliedVersion" | "pending" | "rollout" | "liveLeases" | "minReaderVersion"
  >,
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
  let database: DatabaseSync | undefined;
  try {
    database = new Database(path, { readOnly: true });
    const appliedVersion = stampOf(database);
    return reportOf(path, {
      appliedVersion,
      ...(appliedVersion === 0 ? {} : { minReaderVersion: minReaderOf(database) }),
      liveLeases: liveLeasesOf(database),
      ...standingOf(database, appliedVersion),
    });
  } catch (error) {
    throw unopenedFile(path, error);
  } finally {
    database?.close();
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
