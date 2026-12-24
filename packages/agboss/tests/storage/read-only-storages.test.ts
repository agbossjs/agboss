import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { openedSettings, openStoragesForReading } from "../../src/storage/settings.js";
import { SchemaSetup } from "../../src/stores/index.js";

/** #1849: what a process that only reads opens its storages with. */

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
