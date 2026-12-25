/**
 * #1617 (ADR-0044): the open of a SQLite file against its stamp, edge by edge — what is read and what is written, in which
 * order, under which lock: a current file or a newer one this build reads is only read (so a read-only connection opens
 * it), a stamp is written inside `BEGIN IMMEDIATE` after reading again, so a build that races neither lowers a newer stamp
 * nor stamps over a file it cannot read, and a failed stamp is rolled back.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { BASELINE_TABLES } from "../../../src/infrastructure/sqlite/sqlite-baseline-schema.js";
import {
  checkedSchemaVersion,
  holdsAgbossTables,
  minReaderOf,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const OLD_TABLE =
  "CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)";
const NEW_TABLE =
  "CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL)";

/** A database with the stamp table of a build before the column (`minReader` undefined) or of one with it. */
function stampedDatabase(version: number, minReader?: number, path = ":memory:"): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec(minReader === undefined ? OLD_TABLE : NEW_TABLE);
  if (minReader === undefined)
    database.prepare("INSERT INTO agboss_schema (id, version) VALUES (1, ?)").run(version);
  else
    database
      .prepare("INSERT INTO agboss_schema (id, version, min_reader_version) VALUES (1, ?, ?)")
      .run(version, minReader);
  return database;
}

/** The statements run on a database, in order, and a hook that may act before one of them. */
function spied(
  database: DatabaseSync,
  before: (sql: string) => void = () => undefined,
): { readonly database: DatabaseSync; readonly statements: string[] } {
  const statements: string[] = [];
  const proxy = new Proxy(database, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (property !== "exec") return method.bind(target);
      return (sql: string) => {
        statements.push(sql);
        before(sql);
        method.call(target, sql);
      };
    },
  });
  return { database: proxy, statements };
}

const refusal = (run: () => void): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

/** The version of the build after this one. */
const NEWER = SQLITE_SCHEMA_VERSION + 1;

describe("#1617: reading the stamp", () => {
  it("a stamp table with no row is the stamp 0; a stamp that is no number is an error, not a version", () => {
    const empty = new DatabaseSync(":memory:");
    empty.exec(OLD_TABLE);
    const text = new DatabaseSync(":memory:");
    text.exec(OLD_TABLE);
    text.exec("INSERT INTO agboss_schema (id, version) VALUES (1, 'abc')");

    expect(stampOf(empty)).toBe(0);
    expect(() => stampOf(text)).toThrow();
  });

  it("the min reader is the column's when the table has it, the stamp itself when it does not", () => {
    expect(minReaderOf(stampedDatabase(117, 105))).toBe(105);
    expect(minReaderOf(stampedDatabase(117))).toBe(117);
  });

  it("a min reader that is no number is an error", () => {
    const database = new DatabaseSync(":memory:");
    database.exec(
      "CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY, version INTEGER, min_reader_version)",
    );
    database.exec(
      "INSERT INTO agboss_schema (id, version, min_reader_version) VALUES (1, 117, 'x')",
    );

    expect(() => minReaderOf(database)).toThrow();
  });

  it("holdsAgbossTables sees a table of the baseline and not a table of the application", () => {
    const own = new DatabaseSync(":memory:");
    own.exec("CREATE TABLE orders (id TEXT)");
    const agboss = new DatabaseSync(":memory:");
    agboss.exec(`CREATE TABLE ${BASELINE_TABLES[BASELINE_TABLES.length - 1] ?? "x"} (id TEXT)`);

    expect(holdsAgbossTables(own)).toBe(false);
    expect(holdsAgbossTables(agboss)).toBe(true);
  });
});

describe("#1617: a file this build only reads is not locked", () => {
  it("a current file opens on a read-only connection, stamped as it is", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    const readOnly = new DatabaseSync(path, { readOnly: true });

    expect(() => {
      checkedSchemaVersion(readOnly, { now: new Date(0) });
    }).not.toThrow();
    expect(readOnly.isOpen).toBe(true);
    readOnly.close();
  });

  it("a newer file this build reads opens on a read-only connection, and no statement is run on it", () => {
    const path = temporarySqlitePath();
    stampedDatabase(SQLITE_SCHEMA_VERSION + 1, SQLITE_SCHEMA_VERSION, path).close();
    const readOnly = spied(new DatabaseSync(path, { readOnly: true }));

    checkedSchemaVersion(readOnly.database, { now: new Date(0) });

    expect(readOnly.statements).toEqual([]);
  });

  it("a newer file this build does not read is refused with its versions, in the words of the refusal, and the database is closed", () => {
    const newer = SQLITE_SCHEMA_VERSION + 1;
    const database = stampedDatabase(newer, newer);

    const caught = refusal(() => {
      checkedSchemaVersion(database, { now: new Date(0) });
    });

    expect(caught).toBeInstanceOf(StoreError.SchemaTooNew);
    expect((caught as Error).message).toBe(
      `the SQLite file is at schema version ${String(newer)}, newer than this build's ${String(SQLITE_SCHEMA_VERSION)}: a newer @agboss/core migrated it — deploy that version, a migration is not rolled back`,
    );
    expect(database.isOpen).toBe(false);
  });

  it("a database that is opened stays open", () => {
    const database = stampedDatabase(SQLITE_SCHEMA_VERSION, SQLITE_MIN_READER_VERSION);

    checkedSchemaVersion(database, { now: new Date(0) });

    expect(database.isOpen).toBe(true);
  });
});

describe("#1617: the stamp is written under BEGIN IMMEDIATE, after reading again", () => {
  it("an older file: begin, the table, the column, the stamp, commit — and the column is not null with the default of the min reader", () => {
    const database = stampedDatabase(109);
    const run = spied(database);

    checkedSchemaVersion(run.database, { now: new Date(0) });

    expect(run.statements[0]).toBe("BEGIN IMMEDIATE");
    expect(run.statements.at(-1)).toBe("COMMIT");
    const column = database
      .prepare(
        "SELECT \"notnull\", dflt_value FROM pragma_table_info('agboss_schema') WHERE name = 'min_reader_version'",
      )
      .get();
    expect(column).toEqual({ notnull: 1, dflt_value: String(SQLITE_MIN_READER_VERSION) });
    expect(stampOf(database)).toBe(SQLITE_SCHEMA_VERSION);
    expect(minReaderOf(database)).toBe(SQLITE_MIN_READER_VERSION);
  });

  it("a new file's stamp table has the column too, not null with the same default", () => {
    const database = new DatabaseSync(":memory:");

    checkedSchemaVersion(database, { now: new Date(0) });

    const column = database
      .prepare(
        "SELECT \"notnull\", dflt_value FROM pragma_table_info('agboss_schema') WHERE name = 'min_reader_version'",
      )
      .get();
    expect(column).toEqual({ notnull: 1, dflt_value: String(SQLITE_MIN_READER_VERSION) });
    expect(minReaderOf(database)).toBe(SQLITE_MIN_READER_VERSION);
  });

  it("a build that races: the file is stamped newer, readable, between the first read and the lock — its stamp is not lowered", () => {
    const path = temporarySqlitePath();
    const newer = SQLITE_SCHEMA_VERSION + 1;
    stampedDatabase(109, undefined, path).close();
    const other = new DatabaseSync(path);
    const run = spied(new DatabaseSync(path), (sql) => {
      if (sql !== "BEGIN IMMEDIATE") return;
      other.exec(
        "ALTER TABLE agboss_schema ADD COLUMN min_reader_version INTEGER NOT NULL DEFAULT 109",
      );
      other.exec(`UPDATE agboss_schema SET version = ${String(newer)}`);
    });

    checkedSchemaVersion(run.database, { now: new Date(0) });

    expect(stampOf(other)).toBe(newer);
    expect(run.statements).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
  });

  it("a build that races: the file is stamped newer, unreadable — refused after the lock, rolled back, the stamp kept", () => {
    const path = temporarySqlitePath();
    const newer = SQLITE_SCHEMA_VERSION + 1;
    stampedDatabase(109, undefined, path).close();
    const other = new DatabaseSync(path);
    const run = spied(new DatabaseSync(path), (sql) => {
      if (sql !== "BEGIN IMMEDIATE") return;
      other.exec(`UPDATE agboss_schema SET version = ${String(newer)}`);
    });

    const caught = refusal(() => {
      checkedSchemaVersion(run.database, { now: new Date(0) });
    });

    expect(caught).toBeInstanceOf(StoreError.SchemaTooNew);
    expect(caught).toMatchObject({ applied: newer, expected: SQLITE_SCHEMA_VERSION });
    expect(run.statements).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
    expect(stampOf(other)).toBe(newer);
  });

  it("a refusal inside the lock rolls back before it is thrown: a stamp 1 beside no table of the baseline predates it", () => {
    const run = spied(stampedDatabase(1));

    const caught = refusal(() => {
      checkedSchemaVersion(run.database, { now: new Date(0) });
    });

    expect(caught).toBeInstanceOf(StoreError.SchemaMissing);
    expect(run.statements).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
  });

  it("a stamp 0 beside a table of the baseline predates it, beside none the file is new", () => {
    const withTable = new DatabaseSync(":memory:");
    withTable.exec(OLD_TABLE);
    withTable.exec("INSERT INTO agboss_schema (id, version) VALUES (1, 0)");
    withTable.exec(`CREATE TABLE ${BASELINE_TABLES[0] ?? "x"} (id TEXT)`);
    const without = new DatabaseSync(":memory:");
    without.exec(OLD_TABLE);
    without.exec("INSERT INTO agboss_schema (id, version) VALUES (1, 0)");

    expect(
      refusal(() => {
        checkedSchemaVersion(withTable, { now: new Date(0) });
      }),
    ).toBeInstanceOf(StoreError.SchemaMissing);
    checkedSchemaVersion(without, { now: new Date(0) });
    expect(stampOf(without)).toBe(SQLITE_SCHEMA_VERSION);
  });

  it("a commit that fails after the transaction is gone rethrows its own error, with no rollback", () => {
    const database = stampedDatabase(109);
    const run = spied(database, (sql) => {
      if (sql !== "COMMIT") return;
      database.exec("ROLLBACK");
      throw new Error("the commit failed");
    });

    const caught = refusal(() => {
      checkedSchemaVersion(run.database, { now: new Date(0) });
    });

    expect((caught as Error).message).toBe("the commit failed");
    expect(run.statements.filter((sql) => sql === "ROLLBACK")).toEqual([]);
  });
});
