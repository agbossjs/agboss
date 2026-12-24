import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { StoreError } from "../../core/error-families/store-errors.js";
import { mb, seconds, type Bytes } from "../../units/index.js";
import { systemClock } from "../clock.js";
import { isBusy } from "./sqlite-lock-wait.js";
import { sqliteCodeOf } from "./sqlite-outcome.js";

/**
 * The rewrite a SQLite file owes after an erasure (#1471 AC7). `secure_delete` zeroes a row that is deleted, but not the place
 * a row was moved from when SQLite balanced its pages: a copy can stay in a page's unused part, where no statement finds it.
 * `VACUUM` writes every page anew from the rows that are there. An erasure records the debt in the transaction of its deletes,
 * so a process that dies before the rewrite leaves it to the next scrub.
 */

const TABLE = "agboss_file_rewrites";

/** How many rewrites were asked for, and up to which of them the file was rewritten. */
export const FILE_REWRITES_SCHEMA = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1), owed INTEGER NOT NULL, done INTEGER NOT NULL);`;

const hasTable = (database: DatabaseSync, name: string): boolean =>
  database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined;

/**
 * Whether the file is one of an earlier build, which kept no debts: ask before the baseline makes its tables. Its past erasures
 * may have left copies, so it owes one rewrite; a new file owes none.
 */
export const isWithoutDebts = (database: DatabaseSync): boolean =>
  hasTable(database, "execution_leases") && !hasTable(database, TABLE);

/** The one row of the debts, made with the table. */
export function seedRewrites(database: DatabaseSync, owesOne: boolean): void {
  database
    .prepare(`INSERT OR IGNORE INTO ${TABLE} (id, owed, done) VALUES (1, ?, 0)`)
    .run(owesOne ? 1 : 0);
}

/**
 * Records that the file owes a rewrite: call it in the transaction that erases. A Turn store on a database of its own, in
 * memory, has no table of debts and nothing to rewrite.
 */
export function oweRewrite(database: DatabaseSync): void {
  if (hasTable(database, TABLE))
    database.prepare(`UPDATE ${TABLE} SET owed = owed + 1 WHERE id = 1`).run();
}

/** The largest file an erasure rewrites when `SqliteDriver({ maxErasureRewrite })` says nothing. */
export const DEFAULT_MAX_ERASURE_REWRITE: Bytes = mb(256);

const Debts = z.object({ owed: z.number(), done: z.number() });
const Size = z.object({ bytes: z.number() });

const inMegabytes = (bytes: number): string => `${(bytes / mb(1)).toFixed(1)} MB`;

/**
 * How long a rewrite that failed is not tried again. An erasure asks every store of the file, and each a few times: a full disk
 * would cost the time of a rewrite at each of them. Shorter than the pause between two retention sweeps.
 */
const LEFT_ALONE = seconds(10);

/** SQLite's own error of a rewrite that failed; an error that is not SQLite's is thrown on. */
function sqliteErrorOf(error: unknown): Error {
  // the connection reads a failed statement outside a transaction as an unknown outcome, with SQLite's own error as its cause
  const own = error instanceof StoreError.OutcomeUnknown ? error.cause : error;
  if (!(own instanceof Error) || sqliteCodeOf(own) === undefined) throw error;
  return own;
}

/** What the rewrite of a connection's file runs on. */
interface RewrittenFile {
  readonly path: string;
  readonly database: DatabaseSync;
  serve<TValue>(work: () => TValue): Promise<Awaited<TValue>>;
}

/** One try: the file owes nothing, was rewritten up to the debt `paid`, or was not, and why. */
interface Try {
  readonly paid?: number;
  readonly problem?: string;
}

export class FileRewrite {
  readonly #file: RewrittenFile;
  readonly #limit: number;
  /** A rewrite that failed for another reason than a lock, and when. */
  #failed: { readonly at: number; readonly problem: string } | undefined;

  constructor(file: RewrittenFile, limit: number) {
    this.#file = file;
    this.#limit = limit;
  }

  /**
   * Rewrites the file when it owes it; why it still does, or `undefined`. Never waits for another process's lock: the caller tries
   * again. It holds the file's write lock and this process's event loop for its whole time, which the limit bounds.
   */
  async problem(): Promise<string | undefined> {
    const { path, database } = this.#file;
    if (path === ":memory:") return undefined;
    // queued behind an open `runOnce`, and outside every transaction: SQLite refuses a VACUUM inside one
    const { paid, problem } = await this.#file.serve(() => this.#tried());
    if (paid === undefined) return problem;
    try {
      await this.#file.serve(() =>
        database.prepare(`UPDATE ${TABLE} SET done = MAX(done, ?) WHERE id = 1`).run(paid),
      );
    } catch (error) {
      // rewritten, but not written down: the next scrub does it again
      if (!(error instanceof StoreError.LockTimeout)) throw error;
      return error.message;
    }
    return undefined;
  }

  #tried(): Try {
    const { database } = this.#file;
    // read before the rewrite: what another process erases after this read is a debt of its own
    const { owed, done } = Debts.parse(
      database.prepare(`SELECT owed, done FROM ${TABLE} WHERE id = 1`).get(),
    );
    if (done >= owed) return {};
    const tooLarge = this.#tooLarge();
    if (tooLarge !== undefined) return { problem: tooLarge };
    const now = systemClock.monotonicNow();
    if (this.#failed !== undefined && now - this.#failed.at < LEFT_ALONE)
      return { problem: this.#failed.problem };
    try {
      // `isWriteSql` does not name VACUUM, so the attempt opens no transaction around it: SQLite would refuse it there.
      // `summaries` stores undeclared rowids of `terns`. SQLite promises to keep only declared ones; its VACUUM keeps the others too
      // while the table has an index, and numbers a table without one anew. `erase-actor-privacy.test.ts` pins it for `terns`.
      database.exec("VACUUM");
      return { paid: owed };
    } catch (error) {
      const own = sqliteErrorOf(error);
      // a lock is refused before anything is read, and may be gone at the next try
      if (!isBusy(own)) this.#failed = { at: now, problem: own.message };
      return { problem: own.message };
    }
  }

  #tooLarge(): string | undefined {
    if (this.#limit === 0) return "maxErasureRewrite is 0, so it is never rewritten";
    const { bytes } = Size.parse(
      this.#file.database
        .prepare(
          "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()",
        )
        .get(),
    );
    return bytes > this.#limit
      ? `it has ${inMegabytes(bytes)}, more than maxErasureRewrite: ${inMegabytes(this.#limit)}`
      : undefined;
  }
}
