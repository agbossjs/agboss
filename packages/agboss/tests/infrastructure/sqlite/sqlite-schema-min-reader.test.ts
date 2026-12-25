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

/** The stamps of a file this build made or migrated, and the version of the build after it. */
const CURRENT = {
  version: SQLITE_SCHEMA_VERSION,
  min_reader_version: SQLITE_MIN_READER_VERSION,
};
const NEWER = SQLITE_SCHEMA_VERSION + 1;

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
  it("the stamp of this build is 119, and no older build reads it (#1341: it would ignore begun undos and held stops; 118 is the live fork)", () => {
    expect([SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION]).toEqual([119, 119]);
  });

  it("a new file is stamped (119, min reader 119)", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    expect(stampsOf(path)).toEqual({
      version: SQLITE_SCHEMA_VERSION,
      min_reader_version: SQLITE_SCHEMA_VERSION,
    });
  });

  it("a 109 file, with no column, is migrated: the column is added, the stamp is (119, 119), its other tables stay", () => {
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

  it("a file the 0.1.2 baseline wrote (107) ends at (119, 119) too", () => {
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
  const newer = SQLITE_SCHEMA_VERSION + 1;

  it.each([109, 110, 111, 113, 114, 115, 116, 117, 118, SQLITE_SCHEMA_VERSION])(
    "a file at 120 whose min reader is %i opens as it is: no stamp written, its own table kept",
    (minReader) => {
      const path = laterFile(newer, minReader);

      const connection = connectionTo(path);

      expect(connection.columnsOf("later_only")).toEqual(["id"]);
      connection.onDestroy();
      expect(stampsOf(path)).toEqual({ version: newer, min_reader_version: minReader });
    },
  );

  it("a file at 120 whose min reader is 120 is refused with the versions, and left untouched", () => {
    const path = laterFile(newer, newer);

    const caught = refusal(path);

    expect(caught).toBeInstanceOf(StoreError.SchemaTooNew);
    expect(caught).toMatchObject({
      applied: newer,
      expected: SQLITE_SCHEMA_VERSION,
      store: "sqlite",
    });
    expect(stampsOf(path)).toEqual({ version: newer, min_reader_version: newer });
  });

  it("a file at 120 whose min reader is the build's own + 1 is refused, at the build's own it is read (the boundary)", () => {
    expect(refusal(laterFile(newer, SQLITE_SCHEMA_VERSION + 1))).toBeInstanceOf(
      StoreError.SchemaTooNew,
    );
    expect(refusal(laterFile(newer, SQLITE_SCHEMA_VERSION))).toBeUndefined();
  });

  it("a file above this build's with no column (a build before 110) is read as its own stamp: refused", () => {
    const path = file109();
    const old = openSqliteDatabase(path);
    old.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(newer);
    old.close();

    expect(refusal(path)).toBeInstanceOf(StoreError.SchemaTooNew);
  });
});
