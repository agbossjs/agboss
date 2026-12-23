/** #1617: where a stamp stands against this build's — the rollout and the steps between — for every band of stamps. */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BASELINE_TABLES } from "../../../src/infrastructure/sqlite/sqlite-baseline-schema.js";
import {
  MIGRATED_FROM,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { standingOf } from "../../../src/storage/sqlite-schema-standing.js";
import { MigrationSafety } from "../../../src/storage/storage-driver.js";

/** A file stamped `version`, readable from `minReader`; with a table of the baseline when asked. */
function fileAt(version: number, minReader: number, hasTable = false): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(
    "CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL)",
  );
  database
    .prepare("INSERT INTO agboss_schema (id, version, min_reader_version) VALUES (1, ?, ?)")
    .run(version, minReader);
  if (hasTable) database.exec(`CREATE TABLE ${BASELINE_TABLES[0] ?? "x"} (id TEXT)`);
  return database;
}

const STEER = {
  version: MIGRATED_FROM + 1,
  name: "tree-fences-pending-steer",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: MIGRATED_FROM + 1,
};
const COLUMN = {
  version: SQLITE_SCHEMA_VERSION,
  name: "schema-min-reader-version",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: SQLITE_MIN_READER_VERSION,
};

describe("#1617: where a stamp stands", () => {
  it("this build's stamp is current, with nothing between", () => {
    expect(
      standingOf(fileAt(SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION), SQLITE_SCHEMA_VERSION),
    ).toEqual({
      rollout: "current",
      pending: [],
    });
  });

  it("a newer stamp is current while its min reader is at most this build's, too-new above", () => {
    const newer = SQLITE_SCHEMA_VERSION + 1;

    expect(standingOf(fileAt(newer, SQLITE_SCHEMA_VERSION), newer)).toEqual({
      rollout: "current",
      pending: [],
    });
    expect(standingOf(fileAt(newer, SQLITE_SCHEMA_VERSION + 1), newer)).toEqual({
      rollout: "too-new",
      pending: [],
    });
  });

  it("the 0.1.2 baseline has the steer step, stop-required, then the column", () => {
    expect(standingOf(fileAt(MIGRATED_FROM, MIGRATED_FROM), MIGRATED_FROM)).toEqual({
      rollout: "stop-required",
      pending: [STEER, COLUMN],
    });
  });

  it.each([MIGRATED_FROM + 1, SQLITE_SCHEMA_VERSION - 1])(
    "a stamp %i, above the baseline and below this build's, has the column alone, online-safe",
    (stamp) => {
      expect(standingOf(fileAt(stamp, stamp), stamp)).toEqual({
        rollout: "online-safe",
        pending: [COLUMN],
      });
    },
  );

  it("a stamp below the baseline is incompatible, and so is a stamp 0 beside a table of the baseline; a stamp 0 beside none is new", () => {
    expect(standingOf(fileAt(MIGRATED_FROM - 1, 1), MIGRATED_FROM - 1)).toEqual({
      rollout: "incompatible",
      pending: [],
    });
    expect(standingOf(fileAt(0, 0, true), 0)).toEqual({ rollout: "incompatible", pending: [] });
    expect(standingOf(fileAt(0, 0), 0)).toEqual({ rollout: "uninitialized", pending: [] });
    expect(standingOf(fileAt(1, 1), 1)).toEqual({ rollout: "incompatible", pending: [] });
  });
});
