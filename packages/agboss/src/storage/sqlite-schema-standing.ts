import type { DatabaseSync } from "node:sqlite";
import {
  MigrationSafety,
  type MigrationStepInfo,
  type SchemaRolloutState,
} from "./storage-driver.js";
import {
  holdsAgbossTables,
  MIGRATED_FROM,
  minReaderOf,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
} from "../infrastructure/sqlite/sqlite-schema-version.js";

/** The step the open of a `MIGRATED_FROM` file applies (#1529): older builds refuse the stamp above theirs. */
const PENDING_STEER: MigrationStepInfo = {
  version: MIGRATED_FROM + 1,
  name: "tree-fences-pending-steer",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: MIGRATED_FROM + 1,
};

/** The step every open of an older file ends with (#1617): the column `min_reader_version`, which a `109` build never reads. */
const MIN_READER_COLUMN: MigrationStepInfo = {
  version: SQLITE_SCHEMA_VERSION,
  name: "schema-min-reader-version",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: SQLITE_MIN_READER_VERSION,
};

export interface SchemaStanding {
  readonly rollout: SchemaRolloutState;
  readonly pending: readonly MigrationStepInfo[];
}

/**
 * Where a stamp stands against this build's (#1624, #1617): a file of this build's stamp, or a newer one it may read
 * (its `min_reader_version` at most this build's), is `current`; a newer one it may not is `too-new`. A file from the 0.1.2
 * baseline (`MIGRATED_FROM`) has the `stop-required` step of the steer before the column's; one above it has the column's
 * alone, `online-safe`. Below that, a file with a table of the baseline is `incompatible`, and one with none, `uninitialized`.
 */
export function standingOf(database: DatabaseSync, applied: number): SchemaStanding {
  if (applied >= SQLITE_SCHEMA_VERSION)
    return {
      rollout: minReaderOf(database) > SQLITE_SCHEMA_VERSION ? "too-new" : "current",
      pending: [],
    };
  if (applied >= MIGRATED_FROM) {
    const isBaseline = applied === MIGRATED_FROM;
    return {
      rollout: isBaseline ? "stop-required" : "online-safe",
      pending: isBaseline ? [PENDING_STEER, MIN_READER_COLUMN] : [MIN_READER_COLUMN],
    };
  }
  const isNew = applied === 0 && !holdsAgbossTables(database);
  return { rollout: isNew ? "uninitialized" : "incompatible", pending: [] };
}
