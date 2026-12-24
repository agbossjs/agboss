import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { BUSY_TIMEOUT } from "./sqlite-open.js";
import { schemaTooNew, SQLITE_SCHEMA_VERSION, stampOf } from "./sqlite-schema-version.js";

/**
 * A SQLite file opened by a process that only reads (#1849, `agboss mcp-cli --read-only`): SQLite itself refuses every write of
 * the connection, and a file that would have to be made or migrated first is refused, not touched.
 */

/** The refusal of a file that is not there or not at this build's schema. */
const unreadable = (found: string): StoreError.SchemaMissing =>
  StoreError.of(StoreErrorKind.SchemaMissing, {
    message: `${found}, and a read-only command neither creates nor migrates a database: "agboss db status" says what it is at; the application's own start brings it to this build's schema`,
  });

/** Throws unless the file is at this build's schema. */
function assertCurrent(database: DatabaseSync): void {
  const applied = stampOf(database);
  if (applied > SQLITE_SCHEMA_VERSION) throw schemaTooNew(applied, SQLITE_SCHEMA_VERSION);
  if (applied < SQLITE_SCHEMA_VERSION)
    throw unreadable(
      `the SQLite file is at schema version ${String(applied)}, this build's is ${String(SQLITE_SCHEMA_VERSION)}`,
    );
}

/** Opens the file at `path` for reading; waits for another process's lock as the ordinary open does. */
export function openSqliteForReading(path: string): DatabaseSync {
  if (!existsSync(path)) throw unreadable("there is no SQLite file where the storage names one");
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite");
  const database = new Database(path, { readOnly: true, timeout: BUSY_TIMEOUT });
  try {
    assertCurrent(database);
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}
