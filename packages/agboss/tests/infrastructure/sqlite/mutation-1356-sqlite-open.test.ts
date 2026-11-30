/* eslint-disable @typescript-eslint/unbound-method -- the tests compare the methods of a prototype before and after the gate wraps them, and spy on connection methods */
/** #1356: the open of a SQLite file: its folder, its pragmas, and the tries of the switch to WAL under another connection's lock. */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pauses = vi.hoisted(() => ({
  lengths: [] as number[],
  onPause: undefined as ((count: number) => void) | undefined,
}));
const folders = vi.hoisted(() => ({ made: [] as string[] }));

vi.mock("../../../src/infrastructure/clock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infrastructure/clock.js")>()),
  pauseThread: (length: number) => {
    pauses.lengths.push(length);
    if (pauses.lengths.length > 40) throw new Error("the switch never ends");
    pauses.onPause?.(pauses.lengths.length);
  },
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    mkdirSync: (...args: Parameters<typeof original.mkdirSync>) => {
      folders.made.push(String(args[0]));
      return original.mkdirSync(...args);
    },
  };
});

const { BUSY_TIMEOUT, openSqliteDatabase } =
  await import("../../../src/infrastructure/sqlite/sqlite-open.js");

const WAL = "PRAGMA journal_mode = WAL";
const directory = () => mkdtempSync(join(tmpdir(), "agboss-open-"));
const pragma = (database: DatabaseSync, name: string): unknown =>
  Object.values(database.prepare(`PRAGMA ${name}`).get() ?? {})[0];

beforeEach(() => {
  pauses.lengths.length = 0;
  pauses.onPause = undefined;
  folders.made.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The switch fails with `thrown`, whatever the file says, as long as `until` says so. */
function switchFailsWith(thrown: unknown, until: () => boolean = () => true): void {
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    if (sql === WAL && until()) {
      throw thrown;
    }
    exec.call(this, sql);
  });
}

const sqliteError = (errcode: number): Error =>
  Object.assign(new Error(`sqlite ${String(errcode)}`), { errcode });

describe("#1356: opening a database", () => {
  it("makes the folder of a file, none for a database in memory, and gives its pragmas", () => {
    const path = join(directory(), "deeper", "still", "application.sqlite");
    const database = openSqliteDatabase(path);
    expect(existsSync(path)).toBe(true);
    expect(folders.made).toEqual([join(path, "..")]);
    expect(pragma(database, "journal_mode")).toBe("wal");
    expect(pragma(database, "foreign_keys")).toBe(1);
    expect(pragma(database, "busy_timeout")).toBe(BUSY_TIMEOUT);
    database.close();

    folders.made.length = 0;
    const memory = openSqliteDatabase(":memory:", 1234);
    expect(folders.made).toEqual([]);
    expect(pragma(memory, "busy_timeout")).toBe(1234);
    expect(pragma(memory, "foreign_keys")).toBe(1);
    memory.close();
    expect(pauses.lengths).toEqual([]);
  });

  it("closes the file again when a pragma fails, and fails with that error", () => {
    const path = join(directory(), "not-a-database.sqlite");
    writeFileSync(
      path,
      "this is no database, only text that is long enough to be read as a header",
    );
    const close = vi.spyOn(DatabaseSync.prototype, "close");

    expect(() => openSqliteDatabase(path)).toThrow(/not a database/);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("an error of the switch that is not SQLite's busy answer fails at once, with no pause", () => {
    for (const thrown of [
      new Error("no code"),
      sqliteError(6),
      sqliteError(19),
      Object.assign(new Error("text code"), { errcode: "5" }),
      { errcode: 5 },
      "busy",
    ]) {
      switchFailsWith(thrown);
      const path = join(directory(), "a.sqlite");
      let caught: unknown;
      try {
        openSqliteDatabase(path, 100);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(thrown);
      expect(pauses.lengths).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it("a busy answer is tried again after pauses that start at 1, double up to 50 and end at the timeout", () => {
    const busy = sqliteError(5);
    switchFailsWith(busy);

    let caught: unknown;
    try {
      openSqliteDatabase(join(directory(), "a.sqlite"), 200);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(busy);
    expect(pauses.lengths).toEqual([1, 2, 4, 8, 16, 32, 50, 50, 37]);
  });

  it("the last pause is cut to what is left of the timeout", () => {
    switchFailsWith(sqliteError(5));
    expect(() => openSqliteDatabase(join(directory(), "a.sqlite"), 20)).toThrow(/sqlite 5/);
    expect(pauses.lengths).toEqual([1, 2, 4, 8, 5]);
  });

  it("an extended busy code is a busy answer too, and a free lock ends the tries", () => {
    let busyFor = 3;
    switchFailsWith(sqliteError(261), () => pauses.lengths.length < busyFor);

    const database = openSqliteDatabase(join(directory(), "a.sqlite"), 1000);

    expect(pauses.lengths).toEqual([1, 2, 4]);
    expect(pragma(database, "journal_mode")).toBe("wal");
    busyFor = 0;
    database.close();
  });

  it("another connection's lock on a file not yet in WAL mode is waited for, then the file opens", () => {
    const path = join(directory(), "locked.sqlite");
    const holder = new DatabaseSync(path);
    holder.exec("CREATE TABLE rows (row TEXT)");
    holder.exec("BEGIN EXCLUSIVE");
    pauses.onPause = (count) => {
      if (count === 2) holder.exec("COMMIT");
    };

    const database = openSqliteDatabase(path, 500);

    expect(pauses.lengths).toEqual([1, 2]);
    expect(pragma(database, "journal_mode")).toBe("wal");
    expect(database.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: 0 });
    database.close();
    holder.close();
  });
});
