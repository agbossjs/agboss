import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ScrubbableStore } from "../execution-erasure.js";
import type { SqliteConnection } from "./sqlite-connection.js";

const Checkpoint = z.object({ busy: z.union([z.number(), z.bigint()]) });

/** One try to empty the write-ahead log of `database`'s file; whether it is empty now. */
const truncatedLog = (database: DatabaseSync): boolean =>
  Number(Checkpoint.parse(database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).busy) === 0;

/**
 * The try at the open of a file: a process that was killed before its log could be emptied leaves the erased text in it. Never
 * fails a start and, with a `busy_timeout` of 0, never holds one up: what it could not do is the next sweep's.
 */
export function scrubAtOpen(database: DatabaseSync): void {
  try {
    truncatedLog(database);
  } catch {
    // the sweeps try again, and their failure is told
  }
}

/**
 * `scrubStorage` of a SQLite store (#1471 AC7, Decision 118): `PRAGMA wal_checkpoint(TRUNCATE)` on its file, so that
 * what an erasure overwrote or deleted is gone from the write-ahead log too — `secure_delete` zeroes the page of the
 * main file, but the log still holds the earlier image of it until a checkpoint moves it and the log is truncated.
 * The checkpoint is complete only when no reader of another connection holds the log (`busy` is 0): then the log is
 * empty. One try; the engine asks again while it is not.
 */
export const scrubbingOn =
  (connection: () => SqliteConnection): ScrubbableStore["scrubStorage"] =>
  async () => {
    const { path } = connection();
    const isClean = await connection().serve(() => truncatedLog(connection().database));
    return { file: path, isClean };
  };
