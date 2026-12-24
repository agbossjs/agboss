import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { sqliteCodeOf } from "./sqlite-outcome.js";

/** What a process that only reads is told of a SQLite file it may not use as it is (#1849): never SQLite's own words. */

/** The refusal of a file that is not there or not at this build's schema. */
export const unreadable = (found: string, cause?: unknown): StoreError.SchemaMissing =>
  StoreError.of(StoreErrorKind.SchemaMissing, {
    message: `${found}, and a read-only command neither creates nor migrates a database: "agboss db status" says what it is at; the application's own start brings it to this build's schema`,
    ...(cause === undefined ? {} : { cause }),
  });

/** SQLite's primary result codes: a write to what cannot be written, and a file it cannot open. */
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;

/**
 * What a reader is told of a file this process may not open: SQLite reads a file in WAL mode with two files beside it
 * (`-shm`, `-wal`), which the last writer removed, so a reader needs to write to the folder. Any other error is itself.
 */
export function unopenedFile(path: string, error: unknown): unknown {
  const code = sqliteCodeOf(error);
  if (code !== SQLITE_READONLY && code !== SQLITE_CANTOPEN) return error;
  const why =
    code === SQLITE_READONLY
      ? "this process may not write to its folder, where SQLite keeps the two files (-shm and -wal) it reads such a database with — give the user"
      : "it cannot be opened — give the user";
  return StoreError.of(StoreErrorKind.DeploymentUnsupported, {
    message: `the SQLite file ${path} is not read: ${why} of this process access to the file and write access to the folder, or run the command as the application's user`,
    cause: error,
  });
}

/** What a component's start is told when it has to make or change a table in a file opened for reading. */
export const unmadeTable = (error: unknown): unknown =>
  sqliteCodeOf(error) === SQLITE_READONLY
    ? unreadable(
        "a component of the application makes or changes a table of the SQLite file when it starts",
        error,
      )
    : error;
