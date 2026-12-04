import { z } from "zod";
import type { ScrubbableStore } from "../execution-erasure.js";
import type { SqliteConnection } from "./sqlite-connection.js";

const Checkpoint = z.object({ busy: z.union([z.number(), z.bigint()]) });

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
    const row = await connection().serve(() =>
      connection().database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(),
    );
    return { file: path, isClean: Number(Checkpoint.parse(row).busy) === 0 };
  };
