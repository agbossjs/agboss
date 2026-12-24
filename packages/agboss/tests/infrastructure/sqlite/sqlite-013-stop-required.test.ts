/**
 * #1617, ADR-0044: from 0.1.3 to this release a SQLite file is stopped, migrated, started. A lease an old process has not released
 * refuses the first open, with the file as it was; `agboss db migrate` is the same step by hand, `--online-only` refuses it, and
 * `--allow-live-leases` is the way on after a crash. A file of a build that reads what this one stamps is not asked.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { DatabaseStorage } from "../../../src/index.js";
import { openSqliteDatabase } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { SqliteDriver } from "../../../src/storage/drivers.js";
import { assembledStorageOf } from "../../../src/storage/storage-assembly.js";
import { migratedDatabaseOf } from "../../../src/storage/storage-migrate.js";
import { days } from "../../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

/** The stamp of the released 0.1.3. */
const RELEASED_013 = 108;

/** A file stamped `stamp` without the root queue, with one lease: `released` or still held. */
function fileOf(stamp: number, released: 0 | 1): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const old = openSqliteDatabase(path);
  old.exec("DROP TABLE root_execution_queue");
  old
    .prepare(
      `INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released)
       VALUES ('default', 'root-1', 'pod-old', 1, 1, ?)`,
    )
    .run(released);
  old.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(stamp);
  old.close();
  return path;
}

/** The stamp of the file, and whether it has the root queue. */
function stateOf(path: string): { readonly stamp: number; readonly hasQueue: boolean } {
  const database = openSqliteDatabase(path);
  try {
    const queue = database
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'root_execution_queue'")
      .get();
    return { stamp: stampOf(database), hasQueue: queue !== undefined };
  } finally {
    database.close();
  }
}

const migrate = (
  path: string,
  options: {
    readonly allowLiveLeases?: boolean;
    readonly onlineOnly?: boolean;
    readonly dryRun?: boolean;
  } = {},
) => {
  @DatabaseStorage({
    driver: SqliteDriver({ path }),
    auditLogTtl: days(1),
    ledgerEntriesTtl: days(1),
  })
  class FileStorage {}
  return migratedDatabaseOf(
    assembledStorageOf(FileStorage),
    {},
    { allowLiveLeases: false, ...options },
  );
};

const UNTOUCHED = { stamp: RELEASED_013, hasQueue: false };
const MIGRATED = { stamp: SQLITE_SCHEMA_VERSION, hasQueue: true };

describe("the first open of a 0.1.3 file", () => {
  it("is refused while an old process holds a lease, the file as it was, and says what to do", () => {
    const path = fileOf(RELEASED_013, 0);

    expect(() => connectionTo(path)).toThrow(StoreError.LiveLeases);
    expect(() => connectionTo(path)).toThrow(
      /1 execution lease .*stop every instance.*agboss db migrate --allow-live-leases/,
    );
    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it("migrates it once every lease is released", () => {
    const path = fileOf(RELEASED_013, 1);

    connectionTo(path).onDestroy();

    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it("asks no lease of a file whose build reads what this one stamps, nor of a current one", () => {
    for (const stamp of [SQLITE_MIN_READER_VERSION, SQLITE_SCHEMA_VERSION]) {
      const path = fileOf(stamp, 0);
      connectionTo(path).onDestroy();
      expect(stateOf(path)).toEqual(MIGRATED);
    }
  });
});

describe("agboss db migrate on a SQLite file", () => {
  it("applies the steps of a 0.1.3 file with no lease held, and none the second time", async () => {
    const path = fileOf(RELEASED_013, 1);

    const done = await migrate(path);

    expect(done).toMatchObject({ backend: "sqlite", dryRun: false });
    expect(done?.applied).toContain("root-execution-queue");
    expect(done?.applied).toEqual(done?.report?.pending.map((step) => step.name));
    expect(stateOf(path)).toEqual(MIGRATED);
    expect((await migrate(path))?.applied).toEqual([]);
  });

  it("refuses it under --online-only and while a lease is held; --allow-live-leases goes on", async () => {
    const path = fileOf(RELEASED_013, 0);

    await expect(migrate(path, { onlineOnly: true })).rejects.toMatchObject({
      code: "store.migration-refused",
      details: { reason: "stop-required" },
    });
    await expect(migrate(path)).rejects.toThrow(StoreError.LiveLeases);
    expect(stateOf(path)).toEqual(UNTOUCHED);

    await migrate(path, { allowLiveLeases: true });
    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it("changes nothing on a dry run, and makes no file that is not there", async () => {
    const path = fileOf(RELEASED_013, 1);
    expect((await migrate(path, { dryRun: true }))?.applied).toContain("root-execution-queue");
    expect(stateOf(path)).toEqual(UNTOUCHED);

    const missing = join(dirname(path), "missing.sqlite");
    expect((await migrate(missing))?.applied).toEqual([]);
    expect(existsSync(missing)).toBe(false);
    expect((await migrate(":memory:"))?.applied).toEqual([]);
  });
});
