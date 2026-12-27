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
 * so a process that dies before the rewrite leaves it to the next scrub. An erasure that finds no row changes none, the debt's
 * included: its request asks for the rewrite before it completes, also when another process takes it over.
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

/** One try: the file needs no rewrite, was rewritten (and pays the debt up to `paid`, if any), or was not, and why. */
interface Try {
  readonly paid?: number | undefined;
  readonly problem?: string;
  /** Whether the table says that the file owes one. */
  readonly isRecorded?: boolean;
}

/**
 * Records the rewrite an erasure asked for in vain, for the next sweep: the erasure changed no row, so nothing else says it. `false`
 * when another process held the lock past the wait.
 */
const isDebtRecorded = async (file: RewrittenFile): Promise<boolean> => {
  try {
    await file.serve(() => {
      oweRewrite(file.database);
    });
    return true;
  } catch (error) {
    if (!(error instanceof StoreError.LockTimeout)) throw error;
    return false;
  }
};

/** Writes down that the file was rewritten up to the debt `paid`; why it could not, or `undefined`. */
const debtPaid = async (file: RewrittenFile, paid: number): Promise<string | undefined> => {
  try {
    await file.serve(() =>
      file.database.prepare(`UPDATE ${TABLE} SET done = MAX(done, ?) WHERE id = 1`).run(paid),
    );
    return undefined;
  } catch (error) {
    // rewritten, but not written down: the next scrub does it again
    if (!(error instanceof StoreError.LockTimeout)) throw error;
    return error.message;
  }
};

export class FileRewrite {
  readonly #file: RewrittenFile;
  readonly #limit: number;
  /** A rewrite that failed for another reason than a lock, and when. */
  #failed: { readonly at: number; readonly problem: string } | undefined;
  /** The erasures the file was rewritten for: their other stores ask for the same rewrite, also while another erasure completes. */
  readonly #paidFor = new WeakSet();
  /** An erasure that asked for a rewrite that was not made, and whose debt could not be recorded either. */
  #unrecorded: object | undefined;

  constructor(file: RewrittenFile, limit: number) {
    this.#file = file;
    this.#limit = limit;
  }

  /**
   * Rewrites the file when it owes it, or once for `erasure`; why it was not, or `undefined`. The rewrite never waits for another
   * process's lock: the caller tries again. It holds the file's write lock and this process's event loop for its whole time, which
   * the limit bounds.
   */
  async problem(erasure?: object): Promise<string | undefined> {
    if (this.#file.path === ":memory:") return undefined;
    const isAsked = erasure !== undefined && !this.#paidFor.has(erasure);
    // queued behind an open `runOnce`, and outside every transaction: SQLite refuses a VACUUM inside one
    const { paid, problem, isRecorded } = await this.#file.serve(() => this.#tried(isAsked));
    if (problem !== undefined) {
      if (isRecorded !== true) await this.#record(erasure);
      return problem;
    }
    if (isAsked) this.#paidFor.add(erasure);
    return paid === undefined ? undefined : debtPaid(this.#file, paid);
  }

  /** Has a rewrite that was not made recorded. The other stores and tries of one request wait for the lock once; a later sweep waits again. */
  async #record(erasure: object | undefined): Promise<void> {
    // Stryker disable next-line ConditionalExpression: equivalent: #record(undefined) is only reached when #unrecorded is already a non-undefined object
    if (erasure !== undefined && erasure === this.#unrecorded) return;
    const isRecorded = await isDebtRecorded(this.#file);
    this.#unrecorded = isRecorded ? undefined : (erasure ?? this.#unrecorded);
  }

  #tried(isAsked: boolean): Try {
    const { database } = this.#file;
    // read before the rewrite: what another process erases after this read is a debt of its own
    const { owed, done } = Debts.parse(
      database.prepare(`SELECT owed, done FROM ${TABLE} WHERE id = 1`).get(),
    );
    const isRecorded = owed > done;
    if (!isRecorded && !isAsked && this.#unrecorded === undefined) return {};
    const tooLarge = this.#tooLarge();
    if (tooLarge !== undefined) return { problem: tooLarge, isRecorded };
    const now = systemClock.monotonicNow();
    if (this.#failed !== undefined && now - this.#failed.at < LEFT_ALONE)
      return { problem: this.#failed.problem, isRecorded };
    try {
      // `isWriteSql` does not name VACUUM, so the attempt opens no transaction around it: SQLite would refuse it there.
      // A summary stores the undeclared rowids of the Turns it covers. SQLite promises to keep only declared ones; its VACUUM keeps the
      // others too while the table has an index, and numbers a table without one anew. `erase-actor-privacy.test.ts` pins it for Turns.
      database.exec("VACUUM");
      this.#unrecorded = undefined;
      return { paid: isRecorded ? owed : undefined };
    } catch (error) {
      const own = sqliteErrorOf(error);
      // a lock is refused before anything is read, and may be gone at the next try
      if (!isBusy(own)) this.#failed = { at: now, problem: own.message };
      return { problem: own.message, isRecorded };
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
