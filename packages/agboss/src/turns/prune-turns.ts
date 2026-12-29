import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import {
  assertKeptLimits,
  turnsPastLimits,
  type KeptHistoryLimit,
  type KeptSummaries,
  type SizedTurn,
} from "./kept-history.js";
import { placeholders, storedTextOf } from "./schema.js";
import type { ServedStatements } from "./idle-threads.js";
import { AT_ONCE } from "./idle-threads.js";
import type { StatusLog } from "./status-log.js";
import { TURN_STATUSES, type TurnStore } from "./types.js";
import { inWriteTransaction } from "./write-transaction.js";

/**
 * The limits of an active thread (#1661, `@Memory({ keptHistory })`): a thread that never goes idle (a symbol's, one bar a
 * minute) is never reached by the idle sweep, so the Turns past its limits (`turnsPastLimits`) are removed where the next run begins. What hangs on a pruned Turn
 * goes with it (#1689): the pause answers of its run, and the thread's status history from before the oldest Turn kept — but the
 * transition into the state the thread was in then.
 */

const Started = z.object({ created_at: z.string() });

/** When the oldest Turn the thread still holds started; `undefined` when it holds none. */
function oldestStart(db: DatabaseSync, tenantId: string, threadId: string): Date | undefined {
  const row = db
    .prepare(
      "SELECT created_at FROM terns WHERE tenant_id = ? AND thread_id = ? ORDER BY rowid LIMIT 1",
    )
    .get(tenantId, threadId);
  return row === undefined ? undefined : new Date(Started.parse(row).created_at);
}

/** The statuses of a Turn that ended: only these are ever removed; a `running`, `paused` or `queued` one is left. */
const ENDED_STATUSES = ["answered", "failed", "cancelled", "stopped", "guarded"] as const;

const Covered = z.object({ n: z.number() });

/** The position (`rowid`) of the newest Turn a compaction's summaries cover, 0 when it summarised none. */
const coveredBy = (db: DatabaseSync, thread: ThreadKey, memory: string): number =>
  Covered.parse(
    db
      .prepare(
        "SELECT COALESCE(MAX(to_seq), 0) AS n FROM summaries WHERE tenant_id = ? AND thread_id = ? AND compaction = ?",
      )
      .get(thread.tenantId, thread.threadId, memory),
  ).n;

/** A thread's key. */
interface ThreadKey {
  readonly tenantId: string;
  readonly threadId: string;
}

/** Removes the summaries of every memory that is none of `compactions`: nobody reads them, and they would take room for ever. */
function unusedGone(
  db: DatabaseSync,
  thread: ThreadKey,
  compactions: readonly KeptSummaries[],
): void {
  db.prepare(
    `DELETE FROM summaries WHERE tenant_id = ? AND thread_id = ?
     AND compaction NOT IN (${placeholders(compactions.length)})`,
  ).run(thread.tenantId, thread.threadId, ...compactions.map(({ memory }) => memory));
}

/** Removes the summaries of a compaction its readers no longer see: all but its newest `summaries` (its newest one always stays). */
function supersededGone(db: DatabaseSync, thread: ThreadKey, kept: KeptSummaries): void {
  const args = [thread.tenantId, thread.threadId, kept.memory];
  db.prepare(
    `DELETE FROM summaries WHERE tenant_id = ? AND thread_id = ? AND compaction = ? AND rowid NOT IN
     (SELECT rowid FROM summaries WHERE tenant_id = ? AND thread_id = ? AND compaction = ?
      ORDER BY to_seq DESC, rowid DESC LIMIT ?)`,
  ).run(...args, ...args, Math.max(1, kept.summaries));
}

/** The stored size of the thread's summaries: `text` is kept as the JSON `storedSummaryBytes` counts. */
const summaryBytesOf = (db: DatabaseSync, thread: ThreadKey): number =>
  Covered.parse(
    db
      .prepare(
        "SELECT COALESCE(SUM(octet_length(text)), 0) AS n FROM summaries WHERE tenant_id = ? AND thread_id = ?",
      )
      .get(thread.tenantId, thread.threadId),
  ).n;

const TurnSize = z.object({
  seq: z.number(),
  run_id: z.string().nullable(),
  status: z.enum(TURN_STATUSES),
  is_readable: z.number(),
  bytes: z.number(),
});

/** A Turn of the thread as a prune sees it: its size is the length of the five JSON texts `storedTurnBytes` counts. */
interface PrunedRow extends SizedTurn {
  readonly seq: number;
  readonly runId: string | null;
}

/** The thread's Turns, newest first: their sizes only, no text is read (`octet_length` takes it from the row's header). */
const rowsOf = (db: DatabaseSync, thread: ThreadKey): PrunedRow[] =>
  db
    .prepare(
      `SELECT rowid AS seq, run_id, status,
         (status IN ('answered', 'written') AND replyWith <> '${storedTextOf("")}') AS is_readable,
         octet_length(task) + octet_length(replyWith) + octet_length(stop_reason) + octet_length(route)
           + octet_length(steps) AS bytes
       FROM terns WHERE tenant_id = ? AND thread_id = ? ORDER BY rowid DESC`,
    )
    .all(thread.tenantId, thread.threadId)
    .map((row) => {
      const { run_id: runId, is_readable: readable, ...size } = TurnSize.parse(row);
      return { ...size, runId, isReadable: readable === 1 };
    });

/**
 * Removes the Turn at `seq` if it is still ended (one that moved since is left) and, with it, the pause answers of its run
 * unless another Turn of that run stays: one transaction, so an answer never outlives its Turn nor goes while the Turn stays.
 * How many Turns went, 0 or 1.
 */
function removed(
  db: DatabaseSync,
  tenantId: string,
  threadId: string,
  turn: { readonly seq: number; readonly runId: string | null },
): number {
  const args: SQLInputValue[] = [tenantId, threadId, turn.seq, ...ENDED_STATUSES];
  db.exec("BEGIN IMMEDIATE");
  try {
    const { changes } = db
      .prepare(
        `DELETE FROM terns WHERE tenant_id = ? AND thread_id = ? AND rowid = ?
         AND status IN (${placeholders(ENDED_STATUSES.length)})`,
      )
      .run(...args);
    // no condition on what the Turn's delete did: while a Turn of the run stays (this one moved, or another of the run) the
    // `NOT EXISTS` keeps the answers, and a Turn of no run names no root, so nothing matches it
    db.prepare(
      `DELETE FROM pause_answers WHERE tenant_id = ? AND root_execution_id = ?
       AND NOT EXISTS (SELECT 1 FROM terns WHERE tenant_id = ? AND run_id = ?)`,
    ).run(tenantId, turn.runId, tenantId, turn.runId);
    db.exec("COMMIT");
    return Number(changes);
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * What a prune removes: the Turns past `limits`, once the summaries nobody reads are gone, but for a Turn a memory reads that a
 * compaction has still to summarise (`KeptSummaries.isSkipped`). `covered`: the newest Turn every compaction covers.
 */
function pastLimits(
  db: DatabaseSync,
  thread: ThreadKey,
  limits: readonly KeptHistoryLimit[],
  compactions: readonly KeptSummaries[],
): { readonly due: readonly PrunedRow[]; readonly covered: number } {
  return inWriteTransaction(db, () => {
    unusedGone(db, thread, compactions);
    for (const kept of compactions) supersededGone(db, thread, kept);
    // by every one of them; no compaction leaves nothing to wait for
    const coveredByAll = (of: readonly KeptSummaries[]): number =>
      Math.min(Number.POSITIVE_INFINITY, ...of.map(({ memory }) => coveredBy(db, thread, memory)));
    const waited = coveredByAll(compactions.filter(({ isSkipped }) => isSkipped !== true));
    const past = turnsPastLimits(rowsOf(db, thread), limits, summaryBytesOf(db, thread));
    return {
      due: past.filter(({ isReadable, seq }) => !isReadable || seq <= waited),
      covered: coveredByAll(compactions),
    };
  });
}

export function pruneMethods(
  db: DatabaseSync,
  log: StatusLog,
  served: ServedStatements = AT_ONCE,
): Pick<TurnStore, "pruneThreadTurns"> {
  return {
    pruneThreadTurns: async (tenantId, threadId, limits, compactions = [], isPinned) => {
      assertKeptLimits(limits);
      const thread = { tenantId, threadId };
      const { due, covered } = await served(() => pastLimits(db, thread, limits, compactions));
      let total = 0;
      let unsummarised = 0;
      for (const { seq, runId, isReadable } of due) {
        // a Turn something else still reads its outcome from (an A2A task not settled) is kept
        if (runId !== null && (await isPinned?.({ tenantId, rootExecutionId: runId }))) continue;
        const gone = await served(() => removed(db, tenantId, threadId, { seq, runId }));
        total += gone;
        if (isReadable && seq > covered) unsummarised += gone;
      }
      // the status history of an active thread grows by two rows a run: it keeps what the Turns kept reach back to, and the
      // transition into the state it was in then, so its last row is never removed
      await served(() => {
        const since = oldestStart(db, tenantId, threadId);
        return since === undefined ? 0 : log.trimmed({ tenantId, threadId }, since);
      });
      return { removed: total, unsummarised };
    },
  };
}
