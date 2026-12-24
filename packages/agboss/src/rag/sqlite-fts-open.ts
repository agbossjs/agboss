import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { whileBusy } from "../infrastructure/sqlite/sqlite-lock-wait.js";
import { areStoragesRead } from "../storage/settings.js";
import { checkSchema, openSchema, requireFts5 } from "./sqlite-fts-schema.js";

/**
 * The connection of an FTS index file, its FTS5 probe passed and its schema current (#1576). A lock
 * another process (or another connection of this one) holds while it writes is waited for on the
 * event loop — `whileBusy`, up to the lock deadline, then `StoreError.LockTimeout` — never refused
 * at once: the open runs with no busy timeout of SQLite's own (a blocking wait would hold the event
 * loop, and the writer with it when it is this process's), and the connection keeps `busy_timeout`
 * 5 s once it is up. A refusal that is no lock (no FTS5, a later index version) closes it and throws.
 * A process that only reads (#1906) opens the file for reading: one that is missing or of an older version is refused.
 */
export async function openIndex(path: string): Promise<DatabaseSync> {
  const readOnly = areStoragesRead();
  if (!readOnly) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly });
  try {
    await whileBusy(db, () => {
      requireFts5(db);
      if (readOnly) checkSchema(db);
      else openSchema(db);
    });
    db.exec("PRAGMA busy_timeout = 5000");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
