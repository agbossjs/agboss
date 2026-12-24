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
 * `scrubStorage` of a SQLite store (#1471 AC7, Decision 118): the rewrite the file owes or a request asks for (`sqlite-rewrite.ts`), then
 * `PRAGMA wal_checkpoint(TRUNCATE)`, so that what an erasure overwrote or deleted is gone from the main file and from the
 * write-ahead log — the log holds the earlier image of a page until a checkpoint moves the new one and the log is truncated.
 * The checkpoint is complete only when no reader of another connection holds the log (`busy` is 0): then the log is
 * empty. One try; the engine asks again while it is not.
 */
export const scrubbingOn =
  (connection: () => SqliteConnection): ScrubbableStore["scrubStorage"] =>
  async (asked) => {
    const { path, rewrite, database } = connection();
    const problem = await rewrite.problem(asked?.erasure);
    // tried also when the rewrite was not: a log that a reader held at an earlier scrub is emptied by a later one
    const isLogEmpty = await connection().serve(() => truncatedLog(database));
    if (problem === undefined) return { file: path, isClean: isLogEmpty };
    return { file: path, isClean: false, rewriteProblem: problem };
  };
