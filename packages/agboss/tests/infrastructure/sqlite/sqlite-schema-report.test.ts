/**
 * #1617: what the SQLite driver reports of a file's `min_reader_version` — a newer file is `current` when this build
 * may read it, `too-new` when not — and the steps a file older than this build's stamp still has to take.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DatabaseStorage } from "../../../src/index.js";
import { SqliteDriver } from "../../../src/storage/drivers.js";
import { assembledStorageOf } from "../../../src/storage/storage-assembly.js";
import { inspectedDatabaseOf } from "../../../src/storage/storage-migrate.js";
import { MigrationSafety } from "../../../src/storage/storage-driver.js";
import {
  EFFECT_UNDO_STAMP,
  EXPERIMENTS_STAMP,
  LIVE_FORK_STAMP,
  MIGRATED_FROM,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  TREE_FENCES_UNDOS_STAMP,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { days } from "../../../src/units/index.js";

const folder = mkdtempSync(join(tmpdir(), "agboss-min-reader-"));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

const reportAt = async (path: string) => {
  @DatabaseStorage({
    driver: SqliteDriver({ path }),
    auditLogTtl: days(1),
    ledgerEntriesTtl: days(1),
  })
  class Storage {}
  return inspectedDatabaseOf(assembledStorageOf(Storage), {});
};

/** A file stamped `version`; with a column `min_reader_version` when `minReader` is given (a build before 110 had none). */
function stamped(name: string, version: number, minReader?: number): string {
  const path = join(folder, `${name}.sqlite`);
  const database = new DatabaseSync(path);
  const column = minReader === undefined ? "" : ", min_reader_version INTEGER NOT NULL";
  database.exec(
    `CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL${column})`,
  );
  if (minReader === undefined)
    database.prepare("INSERT INTO agboss_schema (id, version) VALUES (1, ?)").run(version);
  else
    database
      .prepare("INSERT INTO agboss_schema (id, version, min_reader_version) VALUES (1, ?, ?)")
      .run(version, minReader);
  database.close();
  return path;
}

const MIN_READER_STEP = {
  version: 110,
  name: "schema-min-reader-version",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: 109,
};

/** #1689: an older build would ignore the trees' ends, so none reads the file after this step. */
const TREE_ENDS_STEP = {
  version: 111,
  name: "tree-ends-fence-gc",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 111,
};

/** #1843: an older build's erasure would leave who settled a call, so none reads the file after this step. */
const SETTLEMENT_STEP = {
  version: 113,
  name: "outbound-call-settlement",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 113,
};

/** #1621: an older build would not ask who relies on an effect, nor whether it was undone. */
const UNDO_STEP = {
  version: EFFECT_UNDO_STAMP,
  name: "effect-undo-marks",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: EFFECT_UNDO_STAMP,
};

/** #1621: an older build would collect a source's fence row and erase without its live forks. */
const LIVE_FORK_STEP = {
  version: LIVE_FORK_STAMP,
  name: "live-fork-source",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: LIVE_FORK_STAMP,
};

/** #1341: an older build would ignore a tree's begun undos and held stop. */
const TREE_UNDOS_STEP = {
  version: TREE_FENCES_UNDOS_STAMP,
  name: "tree-fences-undos",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: SQLITE_MIN_READER_VERSION,
};

const WAKE_STEP = {
  version: 112,
  name: "wake-refusals",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: 111,
};

/** #1616: an older build would claim past a tenant's cap. */
const FAIR_STEP = {
  version: 114,
  name: "fair-queue-claims",
  safety: "stop-required",
  minReaderVersion: 114,
};

/** #1664: an older build's erasure would leave these rows. */
const ROLLUPS_STEP = {
  version: 115,
  name: "reflection-rollups",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 115,
};

/** #1665: an older build's erasure would leave the sticky pins. */
const EXPERIMENTS_STEP = {
  version: EXPERIMENTS_STAMP,
  name: "online-experiments",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: EXPERIMENTS_STAMP,
};

const QUEUE_STEP = {
  version: 109,
  name: "root-execution-queue",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 109,
};

describe("#1617: the report of a SQLite file says its min reader", () => {
  it("a newer file is current when its min reader is at most this build's, and says it", async () => {
    const path = stamped("readable", SQLITE_SCHEMA_VERSION + 1, SQLITE_SCHEMA_VERSION);

    expect(await reportAt(path)).toMatchObject({
      rollout: "current",
      appliedVersion: SQLITE_SCHEMA_VERSION + 1,
      minReaderVersion: SQLITE_SCHEMA_VERSION,
      pending: [],
    });
  });

  it("a newer file is too-new when its min reader is above this build's", async () => {
    const path = stamped("refused", SQLITE_SCHEMA_VERSION + 1, SQLITE_SCHEMA_VERSION + 1);

    expect(await reportAt(path)).toMatchObject({
      rollout: "too-new",
      minReaderVersion: SQLITE_SCHEMA_VERSION + 1,
    });
  });

  it("a file of a build before the column says its own stamp as its min reader", async () => {
    const path = stamped("columnless-newer", SQLITE_SCHEMA_VERSION + 1);

    expect(await reportAt(path)).toMatchObject({
      rollout: "too-new",
      minReaderVersion: SQLITE_SCHEMA_VERSION + 1,
    });
  });

  it("a file just below this build's stamp has one step, the tree's begun undos and held stop, and is stop-required", async () => {
    const report = await reportAt(stamped("middle", SQLITE_SCHEMA_VERSION - 1));

    expect(report).toMatchObject({
      rollout: "stop-required",
      minReaderVersion: SQLITE_SCHEMA_VERSION - 1,
    });
    expect(report?.pending).toEqual([TREE_UNDOS_STEP]);
  });

  it("a file of the released 0.1.3 (stamp 108) is stop-required, and its min reader is that build", async () => {
    const report = await reportAt(stamped("released-0-1-3", 108));

    expect(report).toMatchObject({ rollout: "stop-required", minReaderVersion: 108 });
    expect(report?.pending).toEqual([
      QUEUE_STEP,
      MIN_READER_STEP,
      TREE_ENDS_STEP,
      WAKE_STEP,
      SETTLEMENT_STEP,
      FAIR_STEP,
      ROLLUPS_STEP,
      EXPERIMENTS_STEP,
      UNDO_STEP,
      LIVE_FORK_STEP,
      TREE_UNDOS_STEP,
    ]);
  });

  it("the 0.1.2 baseline has the stop-required steer and queue steps before the column, the trees' ends, the wake demand's, the settlement's, the fair claims', the rollups', the experiments', the undo marks, the live fork source and the tree undos last", async () => {
    const report = await reportAt(stamped("baseline", MIGRATED_FROM));

    expect(report).toMatchObject({ rollout: "stop-required", minReaderVersion: MIGRATED_FROM });
    expect(report?.pending).toEqual([
      {
        version: MIGRATED_FROM + 1,
        name: "tree-fences-pending-steer",
        safety: MigrationSafety.StopRequired,
        minReaderVersion: MIGRATED_FROM + 1,
      },
      QUEUE_STEP,
      MIN_READER_STEP,
      TREE_ENDS_STEP,
      WAKE_STEP,
      SETTLEMENT_STEP,
      FAIR_STEP,
      ROLLUPS_STEP,
      EXPERIMENTS_STEP,
      UNDO_STEP,
      LIVE_FORK_STEP,
      TREE_UNDOS_STEP,
    ]);
  });

  it("a file below the baseline is incompatible, a stamp of 0 beside no table is uninitialized: neither names a min reader", async () => {
    const old = await reportAt(stamped("old", MIGRATED_FROM - 1));
    const empty = await reportAt(stamped("empty", 0));

    expect(old).toMatchObject({ rollout: "incompatible", pending: [] });
    expect(empty).toMatchObject({ rollout: "uninitialized", pending: [] });
    expect(empty?.minReaderVersion).toBeUndefined();
  });
});
