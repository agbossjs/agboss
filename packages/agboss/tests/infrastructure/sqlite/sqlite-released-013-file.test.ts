/**
 * #1617, ADR-0044: a file that the published 0.1.3 wrote (`fixtures/released-0.1.3.sql`), migrated by this build. Its other test,
 * `sqlite-013-stop-required`, makes old files out of current ones, so only this one has the old tables as they were.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DatabaseStorage } from "../../../src/index.js";
import { ensureBaselineSchema } from "../../../src/infrastructure/sqlite/sqlite-baseline-schema.js";
import { SQLITE_SCHEMA_VERSION } from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { SqliteDriver } from "../../../src/storage/drivers.js";
import { assembledStorageOf } from "../../../src/storage/storage-assembly.js";
import { inspectedDatabaseOf, migratedDatabaseOf } from "../../../src/storage/storage-migrate.js";
import { migrateTurnDatabase } from "../../../src/turns/index.js";
import { days } from "../../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const RELEASED_FILE = readFileSync(new URL("fixtures/released-0.1.3.sql", import.meta.url), "utf8");

/** The tables a run of 0.1.3 fills, and those whose rows the fixture adds by hand. */
const FILLED = [
  "a2a_direct_messages",
  "a2a_messages",
  "a2a_tasks",
  "agboss_erasure_jobs",
  "checkpoints",
  "child_execution_queue",
  "execution_history",
  "paused_executions",
  "terns",
];

function withDatabase<T>(path: string, read: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(path);
  try {
    return read(database);
  } finally {
    database.close();
  }
}

function releasedFile(): string {
  const path = temporarySqlitePath();
  withDatabase(path, (database) => {
    database.exec(RELEASED_FILE);
  });
  return path;
}

const tablesOf = (database: DatabaseSync): string[] =>
  database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => String(row.name));

const columnsOf = (database: DatabaseSync, table: string): string[] =>
  database
    .prepare(`PRAGMA table_info("${table}")`)
    .all()
    .map((row) => String(row.name))
    .sort();

/** Every index of a file with its statement. */
const indexesOf = (database: DatabaseSync): Record<string, string> =>
  Object.fromEntries(
    database
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
      .all()
      .map((row) => [String(row.name), String(row.sql).replaceAll(/\s+/g, " ")]),
  );

/** Every table of a file with its columns. */
const shapeOf = (path: string): Record<string, string[]> =>
  withDatabase(path, (database) =>
    Object.fromEntries(tablesOf(database).map((table) => [table, columnsOf(database, table)])),
  );

/** The rows of the tables in `shape`, by its columns; the stamp is left out, since a migration changes it. */
const rowsOf = (path: string, shape: Record<string, string[]>): Record<string, unknown[]> =>
  withDatabase(path, (database) =>
    Object.fromEntries(
      Object.entries(shape)
        .filter(([table]) => table !== "agboss_schema")
        .map(([table, columns]) => [
          table,
          database
            .prepare(`SELECT ${columns.join(", ")} FROM "${table}" ORDER BY ${columns.join(", ")}`)
            .all(),
        ]),
    ),
  );

function storageOver(path: string) {
  @DatabaseStorage({
    driver: SqliteDriver({ path }),
    auditLogTtl: days(1),
    ledgerEntriesTtl: days(1),
  })
  class FileStorage {}
  return assembledStorageOf(FileStorage);
}

const migrate = (path: string) =>
  migratedDatabaseOf(storageOver(path), {}, { allowLiveLeases: false });
const reportOf = (path: string) => inspectedDatabaseOf(storageOver(path), {});

describe("a file written by the released 0.1.3", () => {
  it("is stop-required, and current after agboss db migrate", async () => {
    const path = releasedFile();
    expect(await reportOf(path)).toMatchObject({
      rollout: "stop-required",
      appliedVersion: 108,
      liveLeases: 0,
    });

    await migrate(path);

    expect(await reportOf(path)).toMatchObject({
      rollout: "current",
      appliedVersion: SQLITE_SCHEMA_VERSION,
      pending: [],
    });
  });

  it("keeps every row it had", async () => {
    const path = releasedFile();
    const shape = shapeOf(path);
    const before = rowsOf(path, shape);
    expect(FILLED.filter((table) => (before[table] ?? []).length === 0)).toEqual([]);

    await migrate(path);

    expect(rowsOf(path, shape)).toEqual(before);
  });

  it("gets the tables, columns and indexes of a new file", async () => {
    const path = releasedFile();
    const fresh = temporarySqlitePath();
    withDatabase(fresh, (database) => {
      ensureBaselineSchema(database);
      migrateTurnDatabase(database);
    });

    await migrate(path);

    expect(shapeOf(path)).toMatchObject(shapeOf(fresh));
    expect(withDatabase(path, indexesOf)).toMatchObject(withDatabase(fresh, indexesOf));
  });

  it("after a kill between the stamp and the tables is not current, and both ways finish it", async () => {
    const killed = (): string => {
      const path = releasedFile();
      withDatabase(path, (database) => {
        database.exec(
          `ALTER TABLE agboss_schema ADD COLUMN min_reader_version INTEGER;
           UPDATE agboss_schema SET version = ${String(SQLITE_SCHEMA_VERSION)}, min_reader_version = ${String(SQLITE_SCHEMA_VERSION)}`,
        );
      });
      return path;
    };
    const byHand = killed();
    expect((await reportOf(byHand))?.rollout).toBe("online-safe");
    expect((await migrate(byHand))?.applied).toEqual(["finish-interrupted-migration"]);
    expect((await reportOf(byHand))?.rollout).toBe("current");

    const byStart = killed();
    connectionTo(byStart).onDestroy();
    withDatabase(byStart, migrateTurnDatabase);
    expect((await reportOf(byStart))?.rollout).toBe("current");
  });
});
