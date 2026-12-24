/**
 * #1617 AC3 (ADR-0044): a SQLite file records `(version, min_reader_version)`. A build opening a file above its own
 * version reads it as it is when the file's `min_reader_version` is at most the build's own, and refuses it
 * (`StoreError.SchemaTooNew`) when it is above; a file of a build without the column is read as its own stamp.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import {
  openSqliteDatabase,
  SQLITE_SCHEMA_VERSION,
} from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  minReaderOf,
  SQLITE_MIN_READER_VERSION,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

interface Stamp {
  readonly version: number;
  readonly min_reader_version: number | undefined;
}

const stampsOf = (path: string): Stamp => {
  const database = openSqliteDatabase(path);
  try {
    return {
      version: stampOf(database),
      min_reader_version: database.prepare("SELECT min_reader_version FROM agboss_schema").get()
        ?.min_reader_version as number | undefined,
    };
  } finally {
    database.close();
  }
};

/** A file a later build stamped `version`, readable from `minReader`, with one row of the build's own kept. */
function laterFile(version: number, minReader: number): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const later = openSqliteDatabase(path);
  later
    .prepare("UPDATE agboss_schema SET version = ?, min_reader_version = ? WHERE id = 1")
    .run(version, minReader);
  later.exec("CREATE TABLE later_only (id TEXT PRIMARY KEY)");
  later.close();
  return path;
}

/** A 109 file: the stamp table without the column, as the build before it wrote it. */
function file109(): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const old = openSqliteDatabase(path);
  old.exec("ALTER TABLE agboss_schema DROP COLUMN min_reader_version");
  old.prepare("UPDATE agboss_schema SET version = 109 WHERE id = 1").run();
  old.close();
  return path;
}

const refusal = (path: string): unknown => {
  try {
    connectionTo(path);
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("#1617 AC3: the stamp carries min_reader_version", () => {
  it("the stamp of this build is 112, and no older build reads it (#1843: its erasure would leave who settled a call)", () => {
    expect([SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION]).toEqual([112, 112]);
  });

  it("a new file is stamped (112, min reader 112)", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    expect(stampsOf(path)).toEqual({ version: 112, min_reader_version: 112 });
  });

  it("a 109 file, with no column, is migrated: the column is added, the stamp is (112, 112), its other tables stay", () => {
    const path = file109();
    const before = openSqliteDatabase(path);
    expect([stampOf(before), minReaderOf(before)]).toEqual([109, 109]);
    before.close();

    const connection = connectionTo(path);

    expect(stampsOf(path)).toEqual({ version: 112, min_reader_version: 112 });
    expect(connection.columnsOf("agboss_tree_fences")).toContain("pending_steer");
    connection.onDestroy();
    expect(stampsOf(path)).toEqual({
      version: 112,
      min_reader_version: 112,
    });
  });

  it("a file the 0.1.2 baseline wrote (107) ends at (112, 112) too", () => {
    const path = file109();
    const old = openSqliteDatabase(path);
    old.prepare("UPDATE agboss_schema SET version = 107 WHERE id = 1").run();
    old.close();

    connectionTo(path).onDestroy();

    expect(stampsOf(path)).toEqual({ version: 112, min_reader_version: 112 });
  });
});

describe("#1617 AC3: a newer file an N-1 build reads", () => {
  it.each([109, 110, 111, 112])(
    "a file at 113 whose min reader is %i opens as it is: no stamp written, its own table kept",
    (minReader) => {
      const path = laterFile(113, minReader);

      const connection = connectionTo(path);

      expect(connection.columnsOf("later_only")).toEqual(["id"]);
      connection.onDestroy();
      expect(stampsOf(path)).toEqual({ version: 113, min_reader_version: minReader });
    },
  );

  it("a file at 113 whose min reader is 113 is refused with the versions, and left untouched", () => {
    const path = laterFile(113, 113);

    const caught = refusal(path);

    expect(caught).toBeInstanceOf(StoreError.SchemaTooNew);
    expect(caught).toMatchObject({ applied: 113, expected: 112, store: "sqlite" });
    expect(stampsOf(path)).toEqual({ version: 113, min_reader_version: 113 });
  });

  it("a file at 113 whose min reader is the build's own 112 + 1 is refused, at 112 it is read (the boundary)", () => {
    expect(refusal(laterFile(113, SQLITE_SCHEMA_VERSION + 1))).toBeInstanceOf(
      StoreError.SchemaTooNew,
    );
    expect(refusal(laterFile(113, SQLITE_SCHEMA_VERSION))).toBeUndefined();
  });

  it("a file above this build's with no column (a build before 110) is read as its own stamp: refused", () => {
    const path = file109();
    const old = openSqliteDatabase(path);
    old.prepare("UPDATE agboss_schema SET version = 113 WHERE id = 1").run();
    old.close();

    expect(refusal(path)).toBeInstanceOf(StoreError.SchemaTooNew);
  });
});
