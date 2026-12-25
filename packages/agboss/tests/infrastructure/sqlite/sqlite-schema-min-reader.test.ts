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
  it("the stamp of this build is 116, readable from 116: an older build would leave the sticky pins of an erased person (#1665)", () => {
    expect([SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION]).toEqual([116, 116]);
  });

  it("a new file is stamped (116, min reader 116)", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    expect(stampsOf(path)).toEqual({
      version: SQLITE_SCHEMA_VERSION,
      min_reader_version: SQLITE_SCHEMA_VERSION,
    });
  });

  it("a 109 file, with no column, is migrated: the column is added, the stamp is (116, 116), its other tables stay", () => {
    const path = file109();
    const before = openSqliteDatabase(path);
    expect([stampOf(before), minReaderOf(before)]).toEqual([109, 109]);
    before.close();

    const connection = connectionTo(path);

    expect(stampsOf(path)).toEqual({
      version: SQLITE_SCHEMA_VERSION,
      min_reader_version: SQLITE_SCHEMA_VERSION,
    });
    expect(connection.columnsOf("agboss_tree_fences")).toContain("pending_steer");
    connection.onDestroy();
    expect(stampsOf(path)).toEqual({
      version: SQLITE_SCHEMA_VERSION,
      min_reader_version: SQLITE_SCHEMA_VERSION,
    });
  });

  it("a file the 0.1.2 baseline wrote (107) ends at (116, 116) too", () => {
    const path = file109();
    const old = openSqliteDatabase(path);
    old.prepare("UPDATE agboss_schema SET version = 107 WHERE id = 1").run();
    old.close();

    connectionTo(path).onDestroy();

    expect(stampsOf(path)).toEqual({
      version: SQLITE_SCHEMA_VERSION,
      min_reader_version: SQLITE_SCHEMA_VERSION,
    });
  });
});

describe("#1617 AC3: a newer file an N-1 build reads", () => {
  it.each([109, 110, 111, 113, 114, 115, SQLITE_SCHEMA_VERSION])(
    "a file at 117 whose min reader is %i opens as it is: no stamp written, its own table kept",
    (minReader) => {
      const path = laterFile(117, minReader);

      const connection = connectionTo(path);

      expect(connection.columnsOf("later_only")).toEqual(["id"]);
      connection.onDestroy();
      expect(stampsOf(path)).toEqual({ version: 117, min_reader_version: minReader });
    },
  );

  it("a file at 117 whose min reader is 117 is refused with the versions, and left untouched", () => {
    const path = laterFile(117, 117);

    const caught = refusal(path);

    expect(caught).toBeInstanceOf(StoreError.SchemaTooNew);
    expect(caught).toMatchObject({
      applied: 117,
      expected: SQLITE_SCHEMA_VERSION,
      store: "sqlite",
    });
    expect(stampsOf(path)).toEqual({ version: 117, min_reader_version: 117 });
  });

  it("a file at 117 whose min reader is the build's own 116 + 1 is refused, at 116 it is read (the boundary)", () => {
    expect(refusal(laterFile(117, SQLITE_SCHEMA_VERSION + 1))).toBeInstanceOf(
      StoreError.SchemaTooNew,
    );
    expect(refusal(laterFile(117, SQLITE_SCHEMA_VERSION))).toBeUndefined();
  });

  it("a file above this build's with no column (a build before 110) is read as its own stamp: refused", () => {
    const path = file109();
    const old = openSqliteDatabase(path);
    old.prepare("UPDATE agboss_schema SET version = 117 WHERE id = 1").run();
    old.close();

    expect(refusal(path)).toBeInstanceOf(StoreError.SchemaTooNew);
  });
});
