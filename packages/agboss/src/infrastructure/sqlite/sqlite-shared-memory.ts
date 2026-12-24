import type { DatabaseSync } from "node:sqlite";
import type { ResolvedSettings } from "../../storage/settings.js";
import { mutexOfSqliteFile, SqliteMutex } from "./sqlite-mutex.js";
import { openSqliteForReading } from "./sqlite-read-only.js";
import { checkedSchemaVersion } from "./sqlite-schema-version.js";
import { openSqliteDatabase } from "./sqlite-open.js";

/**
 * A SQLite database in memory that several connections of one process share (#1625): SQLite gives each connection a
 * `:memory:` database of its own, so two instances of a proof would not see each other's rows. The connections run on one
 * handle, under one mutex, as those of one file do. Found by the settings the connection is made with.
 */

/** What a connection runs on. */
export interface OpenedSqlite {
  readonly database: DatabaseSync;
  readonly mutex: SqliteMutex;
}

const memories = new WeakMap<ResolvedSettings, OpenedSqlite>();

/** The settings of the connections that share `database`, which none of them may close: another still works on it. */
export function sharedMemorySettings(database: DatabaseSync): ResolvedSettings {
  const settings: ResolvedSettings = { kind: "sqlite", path: ":memory:" };
  memories.set(settings, { database, mutex: new SqliteMutex() });
  return settings;
}

/** What a connection made with `settings` runs on: what they share, else the database at `path` opened for it alone; its schema stamp is checked, a lease of an older build live by `now`. */
export function openedSqliteOf(settings: ResolvedSettings, path: string, now: Date): OpenedSqlite {
  if (settings.isReadOnly === true)
    return { database: openSqliteForReading(path), mutex: mutexOfSqliteFile(path) };
  const opened = memories.get(settings) ?? {
    database: openSqliteDatabase(path),
    mutex: mutexOfSqliteFile(path),
  };
  checkedSchemaVersion(opened.database, { now });
  return opened;
}
