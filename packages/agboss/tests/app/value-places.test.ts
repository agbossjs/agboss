/** #1471 — what `erase-late-search` says of a value that is left: a planted value for each answer, on a file as the framework opens it. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSqliteDatabase } from "../../src/infrastructure/sqlite/sqlite-open.js";
import { isInFile, placesOf } from "./support/value-places.js";

const VALUE = "secret~1~0~";
let folder = "";
let path = "";
let database: DatabaseSync;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "agboss-value-places-"));
  path = join(folder, "planted.sqlite");
  database = openSqliteDatabase(path);
  database.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, packed BLOB)");
});
afterEach(() => {
  database.close();
  rmSync(folder, { recursive: true, force: true });
});

const insert = (body: string | null, packed: Uint8Array | null): void => {
  database.prepare("INSERT INTO notes (body, packed) VALUES (?, ?)").run(body, packed);
};
const checkpoint = (): void => {
  database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
};
const planted = `${"before ".repeat(20)}${VALUE}`;

describe("where a file holds a value", () => {
  it("in a row: its table and column, a text's and a blob's", () => {
    insert(planted, null);
    insert(null, Buffer.from(planted));

    expect([isInFile(path, VALUE), placesOf(path, VALUE)]).toEqual([
      true,
      ["notes.body", "notes.packed"],
    ]);
  });

  it("in the main file only, no row: a deleted row whose bytes were not overwritten", () => {
    database.exec("PRAGMA secure_delete = OFF");
    insert(planted, null);
    database.exec("DELETE FROM notes");
    checkpoint();

    expect([isInFile(path, VALUE), placesOf(path, VALUE)]).toEqual([true, ["main file, no row"]]);
  });

  it("in the write-ahead log only, no row: the page before the deletion", () => {
    checkpoint();
    insert(planted, null);
    database.exec("DELETE FROM notes");

    expect([isInFile(path, VALUE), placesOf(path, VALUE)]).toEqual([true, ["-wal, no row"]]);
  });

  it("nowhere: a deleted row, its page overwritten and the log emptied", () => {
    insert(planted, null);
    database.exec("DELETE FROM notes");
    checkpoint();

    expect([isInFile(path, VALUE), placesOf(path, VALUE)]).toEqual([false, []]);
  });
});
