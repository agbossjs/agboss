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
/** #1614: the table a released 0.1.3 file (stamp 108) lacks; that build refuses the stamp above its own. */
const QUEUE = {
  version: 109,
  name: "root-execution-queue",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 109,
};
const COLUMN = {
  version: 110,
  name: "schema-min-reader-version",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: 109,
};
/** #1689: an older build would ignore the trees' ends, so none reads the file after this step. */
const ENDS = {
  version: 111,
  name: "tree-ends-fence-gc",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 111,
};

/** #1843: an older build's erasure would leave who settled a call, so none reads the file after this step. */
const SETTLEMENT = {
  version: SQLITE_SCHEMA_VERSION,
  name: "outbound-call-settlement",
  safety: MigrationSafety.StopRequired,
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

  it("the 0.1.2 baseline (107) has the steer and the queue steps, the column, then the trees' ends", () => {
    expect(MIGRATED_FROM).toBe(107);
    expect(standingOf(fileAt(MIGRATED_FROM, MIGRATED_FROM), MIGRATED_FROM)).toEqual({
      rollout: "stop-required",
      pending: [STEER, QUEUE, COLUMN, ENDS, SETTLEMENT],
    });
  });

  it("a file of the released 0.1.3 (108) is stop-required: that build refuses the file once it is migrated", () => {
    expect(standingOf(fileAt(108, 108), 108)).toEqual({
      rollout: "stop-required",
      pending: [QUEUE, COLUMN, ENDS, SETTLEMENT],
    });
  });

  it("a stamp below the min reader (109, 110, 111) is stop-required, though the column's own step is online-safe", () => {
    expect(SQLITE_MIN_READER_VERSION).toBe(112);
    expect(standingOf(fileAt(109, 109), 109)).toEqual({
      rollout: "stop-required",
      pending: [COLUMN, ENDS, SETTLEMENT],
    });
    expect(standingOf(fileAt(110, 109), 110)).toEqual({
      rollout: "stop-required",
      pending: [ENDS, SETTLEMENT],
    });
    expect(standingOf(fileAt(111, 111), 111)).toEqual({
      rollout: "stop-required",
      pending: [SETTLEMENT],
    });
  });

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
