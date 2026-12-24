import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { TURN_SCHEMA_VERSION } from "../../turns/index.js";
import { BUSY_TIMEOUT } from "./sqlite-open.js";
import { unopenedFile, unreadable } from "./sqlite-read-only-refusals.js";
import { isCurrent, SQLITE_SCHEMA_VERSION, stampOf } from "./sqlite-schema-version.js";

/**
 * A SQLite file opened by a process that only reads (#1849, `agboss mcp-cli --read-only`): SQLite itself refuses every write of
 * the connection, and a file that would have to be made or migrated first is refused, not touched.
 */

const TurnVersion = z.object({ user_version: z.number() });

/** Throws unless the file is at this build's schema, or at a newer one this build reads as it is; the Turn tables too. */
function assertCurrent(database: DatabaseSync): void {
  const applied = stampOf(database);
  if (!isCurrent(database, applied))
    throw unreadable(
      `the SQLite file is at schema version ${String(applied)}, this build's is ${String(SQLITE_SCHEMA_VERSION)}`,
    );
  const { user_version: turns } = TurnVersion.parse(database.prepare("PRAGMA user_version").get());
  // none are there at 0: whoever needs them is refused when it makes them
  if (turns > 0 && turns < TURN_SCHEMA_VERSION)
    throw unreadable(
      `the Turn tables of the SQLite file are at version ${String(turns)}, this build's are ${String(TURN_SCHEMA_VERSION)}`,
    );
}

/** Opens the file at `path` for reading; waits for another process's lock as the ordinary open does. */
export function openSqliteForReading(path: string): DatabaseSync {
  if (!existsSync(path)) throw unreadable("there is no SQLite file where the storage names one");
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite");
  let database: DatabaseSync | undefined;
  try {
    database = new Database(path, { readOnly: true, timeout: BUSY_TIMEOUT });
    assertCurrent(database);
    return database;
  } catch (error) {
    database?.close();
    throw unopenedFile(path, error);
  }
}
