import type { DatabaseSync } from "node:sqlite";

/**
 * Runs `write` in one write transaction, so a Turn's outcome and its thread's activity land together
 * (the idle sweep never sees a finished Turn on a thread that looks idle): `BEGIN IMMEDIATE`, unless
 * the connection already is in a transaction.
 */
export function inWriteTransaction<T>(db: DatabaseSync, write: () => T): T {
  const isOpen = (): boolean => db.isTransaction;
  if (isOpen()) return write();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (isOpen()) db.exec("ROLLBACK");
    throw error;
  }
}
