import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { openedSettings, openStoragesForReading } from "../../src/storage/settings.js";
import { inspectedSqliteSchema } from "../../src/storage/sqlite-schema-report.js";
import { SchemaSetup } from "../../src/stores/index.js";
import { migrateTurnDatabase, TURN_SCHEMA_VERSION } from "../../src/turns/schema.js";

/** #1849: what a process that only reads opens its storages with. */

const NOTES = "CREATE TABLE IF NOT EXISTS notes (id TEXT)";
const folder = (): string => mkdtempSync(join(tmpdir(), "read-only-"));
const databaseAt = (path: string) => openedSettings({ kind: "sqlite", path });

describe("a process that opens its storages for reading", () => {
  let release: () => void = () => undefined;
  beforeEach(() => {
    release = openStoragesForReading();
  });
  afterEach(() => {
    release();
  });

  it("a store package that would migrate at the start checks instead", () => {
    const settings = {
      kind: "postgres",
      url: "postgres://db",
      schemaSetup: SchemaSetup.MigrateOnStart,
    };

    expect(openedSettings(settings)).toEqual({ ...settings, schemaSetup: SchemaSetup.Check });
    // nothing a package's own settings would not know
    expect(openedSettings({ kind: "redis", url: "redis://c" })).toEqual({
      kind: "redis",
      url: "redis://c",
    });

    release();
    expect(openedSettings(settings)).toBe(settings);
  });

  it("a SQLite file is read, and SQLite refuses a write to it", () => {
    const path = join(folder(), "a.db");
    release();
    new SqliteConnection(databaseAt(path)).onDestroy();
    release = openStoragesForReading();

    const connection = new SqliteConnection(databaseAt(path));

    expect(connection.database.prepare("SELECT count(*) AS n FROM execution_leases").get()).toEqual(
      { n: 0 },
    );
    expect(() => {
      connection.database.exec("DELETE FROM execution_leases");
    }).toThrow(/readonly/u);
    connection.onDestroy();
  });

  /** A current file with the turn tables, closed; `change` is what another build or component left of it. */
  const currentFile = (change = ""): string => {
    release();
    const path = join(folder(), "a.db");
    const connection = new SqliteConnection(databaseAt(path));
    connection.startupWork(() => {
      migrateTurnDatabase(connection.database);
    });
    connection.ensureSchema("notes", NOTES);
    connection.database.exec(change);
    connection.onDestroy();
    release = openStoragesForReading();
    return path;
  };
  const refusalOf = (work: () => unknown): unknown => {
    try {
      work();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it("a table of the project that is not there yet is a missing schema, not SQLite's refusal of a write", () => {
    const connection = new SqliteConnection(databaseAt(currentFile()));

    // one that is there is read
    connection.ensureSchema("notes", NOTES);
    const refusal = refusalOf(() => {
      connection.ensureSchema("orders", "CREATE TABLE IF NOT EXISTS orders (id TEXT)");
    });

    expect(refusal).toMatchObject({ kind: StoreErrorKind.SchemaMissing });
    expect(String(refusal)).toMatch(/agboss db status/u);
    // another error of a component's start is its own
    expect(() => {
      connection.ensureSchema("wrong", "CREATE TABEL x");
    }).toThrow(/syntax error/u);
    connection.onDestroy();
  });

  it.each([1, TURN_SCHEMA_VERSION - 1])(
    "turn tables of version %i are an older schema: refused before anything reads them",
    (version) => {
      const path = currentFile(`PRAGMA user_version = ${String(version)}`);

      expect(refusalOf(() => new SqliteConnection(databaseAt(path)))).toMatchObject({
        kind: StoreErrorKind.SchemaMissing,
      });
    },
  );

  it("turn tables that were never made are missing", () => {
    release();
    const path = join(folder(), "a.db");
    new SqliteConnection(databaseAt(path)).onDestroy();
    release = openStoragesForReading();
    const connection = new SqliteConnection(databaseAt(path));

    expect(
      refusalOf(() => {
        connection.startupWork(() => {
          migrateTurnDatabase(connection.database);
        });
      }),
    ).toMatchObject({ kind: StoreErrorKind.SchemaMissing });
    connection.onDestroy();
  });

  it("beside an open writer, a write-ahead log whose pages are all in the file is not emptied by the open", () => {
    const path = join(folder(), "a.db");
    release();
    const writer = new SqliteConnection(databaseAt(path));
    // every page is copied: beside an open writer SQLite lets even a read-only connection empty the log then
    writer.ensureSchema("notes", NOTES);
    writer.database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    release = openStoragesForReading();
    const log = (): number => statSync(`${path}-wal`).size;
    const before = log();
    expect(before).toBeGreaterThan(0);

    new SqliteConnection(databaseAt(path)).onDestroy();

    expect(log()).toBe(before);
    writer.onDestroy();
  });

  it.each([
    ["still to be copied", ""],
    ["all copied", "PRAGMA wal_checkpoint(PASSIVE)"],
  ])("a killed writer's log, its pages %s, is read and left as it is", (_pages, checkpoint) => {
    const path = join(folder(), "a.db");
    release();
    const writer = new SqliteConnection(databaseAt(path));
    writer.ensureSchema("notes", NOTES);
    writer.database.exec("INSERT INTO notes VALUES ('n-1')");
    writer.database.exec(checkpoint);
    // what a kill leaves: the file and its log as they are now, no connection closed
    const left = join(folder(), "a.db");
    for (const part of ["", "-wal"]) copyFileSync(path + part, left + part);
    writer.onDestroy();
    release = openStoragesForReading();
    const bytes = () => ["", "-wal"].map((part) => readFileSync(left + part));
    const before = bytes();
    expect(before[1]?.length).toBeGreaterThan(0);

    const connection = new SqliteConnection(databaseAt(left));
    const rows = connection.database.prepare("SELECT id FROM notes").all();
    connection.onDestroy();

    expect(rows).toEqual([{ id: "n-1" }]);
    expect(bytes()).toEqual(before);
  });

  it("leaves SQLite's own two files beside a file nobody has open, and the next writer removes them", () => {
    const path = currentFile();
    const beside = (): string[] => readdirSync(dirname(path)).sort();
    expect(beside()).toEqual(["a.db"]);

    new SqliteConnection(databaseAt(path)).onDestroy();
    expect(beside()).toEqual(["a.db", "a.db-shm", "a.db-wal"]);

    release();
    const writer = new SqliteConnection(databaseAt(path));
    writer.database.exec("DELETE FROM notes");
    writer.onDestroy();
    expect(beside()).toEqual(["a.db"]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "says that the folder cannot be written, or the file not read, with the path and what to do",
    async () => {
      const path = currentFile();
      chmodSync(dirname(path), 0o500);
      const inFolder = refusalOf(() => new SqliteConnection(databaseAt(path)));
      const ofStatus: unknown = await inspectedSqliteSchema(path).catch((error: unknown) => error);
      chmodSync(dirname(path), 0o700);
      chmodSync(path, 0o000);
      const ofFile = refusalOf(() => new SqliteConnection(databaseAt(path)));
      chmodSync(path, 0o600);

      for (const refusal of [inFolder, ofStatus, ofFile]) {
        expect(refusal).toMatchObject({ kind: StoreErrorKind.DeploymentUnsupported });
        expect(String(refusal)).toContain(path);
      }
      expect(String(inFolder)).toMatch(/may not write to its folder.*give the user/u);
      expect(String(ofFile)).toMatch(/cannot be opened.*give the user/u);
    },
  );

  it("a database of the process's own is made as ever", () => {
    const path = join(folder(), "own.db");

    new SqliteConnection(openedSettings({ kind: "sqlite", path, isTemporary: true })).onDestroy();
    new SqliteConnection(databaseAt(":memory:")).onDestroy();

    expect(existsSync(path)).toBe(true);
  });

  it("makes no folder for the files on a disk: one that is not there is told as such", async () => {
    const directory = join(folder(), "files");
    const files = new LocalDiskFileRepository(openedSettings({ kind: "local-disk", directory }));

    await expect(files.ping()).rejects.toThrow(/ENOENT/u);
    expect(existsSync(directory)).toBe(false);

    release();
    await new LocalDiskFileRepository(openedSettings({ kind: "local-disk", directory })).ping();
    expect(existsSync(directory)).toBe(true);
  });
});
