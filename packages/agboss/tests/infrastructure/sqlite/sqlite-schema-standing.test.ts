/** #1617: where a stamp stands against this build's — the rollout and the steps between — for every band of stamps. */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  BASELINE_TABLES,
  ensureBaselineSchema,
} from "../../../src/infrastructure/sqlite/sqlite-baseline-schema.js";
import {
  EFFECT_UNDO_STAMP,
  EXPERIMENTS_STAMP,
  LIVE_FORK_STAMP,
  MIGRATED_FROM,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  TREE_FENCES_UNDOS_STAMP,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { standingOf } from "../../../src/storage/sqlite-schema-standing.js";
import { MigrationSafety } from "../../../src/storage/storage-driver.js";
import { migrateTurnDatabase } from "../../../src/turns/index.js";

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
  version: 113,
  name: "outbound-call-settlement",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 113,
};

/** #1621: an older build would not ask who relies on an effect, nor whether it was undone. */
const UNDO = {
  version: EFFECT_UNDO_STAMP,
  name: "effect-undo-marks",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: EFFECT_UNDO_STAMP,
};
/** #1621: an older build would collect a source's fence row and erase without its live forks. */
const LIVE_FORK = {
  version: LIVE_FORK_STAMP,
  name: "live-fork-source",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: LIVE_FORK_STAMP,
};

/** #1341: an older build would ignore a tree's begun undos and held stop. */
const TREE_UNDOS = {
  version: TREE_FENCES_UNDOS_STAMP,
  name: "tree-fences-undos",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: SQLITE_MIN_READER_VERSION,
};
/** #786: what the wake demand reads. */
const WAKE = {
  version: 112,
  name: "wake-refusals",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: 111,
};
/** #1616: an older build would claim past a tenant's cap. */
const FAIR = {
  version: 114,
  name: "fair-queue-claims",
  safety: "stop-required",
  minReaderVersion: 114,
};

/** #1664: an older build's erasure would leave these rows. */
const ROLLUPS = {
  version: 115,
  name: "reflection-rollups",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 115,
};

/** #1665: an older build's erasure would leave the sticky pins. */
const EXPERIMENTS = {
  version: EXPERIMENTS_STAMP,
  name: "online-experiments",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: EXPERIMENTS_STAMP,
};

describe("#1617: where a stamp stands", () => {
  /** A file as this build leaves it, then changed by `statement`. */
  const wholeFile = (statement = ""): DatabaseSync => {
    const database = fileAt(SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION);
    ensureBaselineSchema(database);
    migrateTurnDatabase(database);
    database.exec(statement);
    return database;
  };

  it("this build's stamp is current, with nothing between", () => {
    expect(standingOf(wholeFile(), SQLITE_SCHEMA_VERSION)).toEqual({
      rollout: "current",
      pending: [],
    });
  });

  it("is current without the Turn tables: the first store that opens makes them", () => {
    const database = fileAt(SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION);
    ensureBaselineSchema(database);

    expect(standingOf(database, SQLITE_SCHEMA_VERSION).rollout).toBe("current");
  });

  it.each([
    ["a table", "DROP TABLE root_execution_queue"],
    [
      "a column",
      "DROP INDEX execution_ids_fence_marks; ALTER TABLE execution_ids DROP COLUMN fence_collected",
    ],
    ["the refused work", "DROP TABLE agboss_wake_refusals"],
    ["a hold's next act", "ALTER TABLE agboss_tree_fences DROP COLUMN hold_action_at"],
    ["who relies on a call", "ALTER TABLE outbound_calls DROP COLUMN relied_by"],
    [
      "the source of a live fork",
      "DROP INDEX agboss_tree_fences_forked_from; ALTER TABLE agboss_tree_fences DROP COLUMN forked_from",
    ],
    ["a step of the Turn tables", "PRAGMA user_version = 3"],
  ])(
    "this build's stamp without %s is not current: a killed migration is to be finished",
    (_, statement) => {
      expect(standingOf(wholeFile(statement), SQLITE_SCHEMA_VERSION)).toEqual({
        rollout: "online-safe",
        pending: [
          {
            version: SQLITE_SCHEMA_VERSION,
            name: "finish-interrupted-migration",
            safety: MigrationSafety.OnlineSafe,
            minReaderVersion: SQLITE_MIN_READER_VERSION,
          },
        ],
      });
    },
  );

  it("is current without an index: tables, columns and indexes are made in one transaction, so no killed migration leaves only an index out, and the next open makes it", () => {
    const database = wholeFile("DROP INDEX execution_ids_fence_marks");
    expect(standingOf(database, SQLITE_SCHEMA_VERSION).rollout).toBe("current");

    ensureBaselineSchema(database);

    expect(
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("execution_ids_fence_marks"),
    ).toBeDefined();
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

  it("the 0.1.2 baseline (107) has the steer and the queue steps, the column, the trees' ends, the wake demand's, the rollups', the experiments', the undo marks and the live fork source", () => {
    expect(MIGRATED_FROM).toBe(107);
    expect(standingOf(fileAt(MIGRATED_FROM, MIGRATED_FROM), MIGRATED_FROM)).toEqual({
      rollout: "stop-required",
      pending: [
        STEER,
        QUEUE,
        COLUMN,
        ENDS,
        WAKE,
        SETTLEMENT,
        FAIR,
        ROLLUPS,
        EXPERIMENTS,
        UNDO,
        LIVE_FORK,
        TREE_UNDOS,
      ],
    });
  });

  it("a file of the released 0.1.3 (108) is stop-required: that build refuses the file once it is migrated", () => {
    expect(standingOf(fileAt(108, 108), 108)).toEqual({
      rollout: "stop-required",
      pending: [
        QUEUE,
        COLUMN,
        ENDS,
        WAKE,
        SETTLEMENT,
        FAIR,
        ROLLUPS,
        EXPERIMENTS,
        UNDO,
        LIVE_FORK,
        TREE_UNDOS,
      ],
    });
  });

  it("a stamp below the min reader (109, 110, 111) is stop-required, though the column's own step is online-safe", () => {
    expect(SQLITE_MIN_READER_VERSION).toBe(119);
    expect(standingOf(fileAt(109, 109), 109)).toEqual({
      rollout: "stop-required",
      pending: [
        COLUMN,
        ENDS,
        WAKE,
        SETTLEMENT,
        FAIR,
        ROLLUPS,
        EXPERIMENTS,
        UNDO,
        LIVE_FORK,
        TREE_UNDOS,
      ],
    });
    expect(standingOf(fileAt(110, 109), 110)).toEqual({
      rollout: "stop-required",
      pending: [ENDS, WAKE, SETTLEMENT, FAIR, ROLLUPS, EXPERIMENTS, UNDO, LIVE_FORK, TREE_UNDOS],
    });
    expect(standingOf(fileAt(111, 111), 111)).toEqual({
      rollout: "stop-required",
      pending: [WAKE, SETTLEMENT, FAIR, ROLLUPS, EXPERIMENTS, UNDO, LIVE_FORK, TREE_UNDOS],
    });
  });

  it("a file of the wake demand (112) has the steps after it, stop-required", () => {
    expect(standingOf(fileAt(112, 111), 112)).toEqual({
      rollout: "stop-required",
      pending: [SETTLEMENT, FAIR, ROLLUPS, EXPERIMENTS, UNDO, LIVE_FORK, TREE_UNDOS],
    });
  });

  it("a file of the settlement (113), the fair claims (114), the rollups (115), the experiments (116), the effect undos (117) or the live fork (118) lacks the steps after it, stop-required", () => {
    expect(standingOf(fileAt(113, 113), 113)).toEqual({
      rollout: "stop-required",
      pending: [FAIR, ROLLUPS, EXPERIMENTS, UNDO, LIVE_FORK, TREE_UNDOS],
    });
    expect(standingOf(fileAt(114, 114), 114)).toEqual({
      rollout: "stop-required",
      pending: [ROLLUPS, EXPERIMENTS, UNDO, LIVE_FORK, TREE_UNDOS],
    });
    expect(standingOf(fileAt(115, 115), 115)).toEqual({
      rollout: "stop-required",
      pending: [EXPERIMENTS, UNDO, LIVE_FORK, TREE_UNDOS],
    });
    expect(standingOf(fileAt(116, 116), 116)).toEqual({
      rollout: "stop-required",
      pending: [UNDO, LIVE_FORK, TREE_UNDOS],
    });
    expect(standingOf(fileAt(117, 117), 117)).toEqual({
      rollout: "stop-required",
      pending: [LIVE_FORK, TREE_UNDOS],
    });
    expect(standingOf(fileAt(118, 118), 118)).toEqual({
      rollout: "stop-required",
      pending: [TREE_UNDOS],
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

  it("reports online-safe when a stamp at or above MIGRATED_FROM is not stop-required", async () => {
    vi.resetModules();
    vi.doMock("../../../src/infrastructure/sqlite/sqlite-schema-version.js", async () => {
      const actual = await vi.importActual<
        typeof import("../../../src/infrastructure/sqlite/sqlite-schema-version.js")
      >("../../../src/infrastructure/sqlite/sqlite-schema-version.js");
      return { ...actual, isStopRequired: () => false };
    });
    try {
      const { standingOf: mockedStandingOf } =
        await import("../../../src/storage/sqlite-schema-standing.js");
      expect(mockedStandingOf(fileAt(MIGRATED_FROM, MIGRATED_FROM), MIGRATED_FROM).rollout).toBe(
        "online-safe",
      );
    } finally {
      vi.doUnmock("../../../src/infrastructure/sqlite/sqlite-schema-version.js");
      vi.resetModules();
    }
  });
});
