import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { placeholders } from "./schema.js";
import type { ServedStatements } from "./idle-threads.js";
import { AT_ONCE } from "./idle-threads.js";
import type { StatusLog } from "./status-log.js";
import type { TurnStore } from "./types.js";

/**
 * The sliding window of an active thread (#1661): a thread that never goes idle (a symbol's, one bar a minute) is
 * never reached by the idle sweep, so its finished Turns are pruned where they are written. What hangs on a pruned Turn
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

const Position = z.object({ seq: z.number() });
const Covered = z.object({ n: z.number() });

/** The position (`rowid`) of the newest Turn a compaction's summaries cover, 0 when it summarised none. */
const coveredBy = (db: DatabaseSync, tenantId: string, threadId: string, memory: string): number =>
  Covered.parse(
    db
      .prepare(
        "SELECT COALESCE(MAX(to_seq), 0) AS n FROM summaries WHERE tenant_id = ? AND thread_id = ? AND compaction = ?",
      )
      .get(tenantId, threadId, memory),
  ).n;

/** The rowid at or below which a Turn is older than the newest `keepLatest` of the thread; 0 when there are not so many. */
function olderThanNewest(
  db: DatabaseSync,
  tenantId: string,
  threadId: string,
  keepLatest: number,
): number {
  const row = db
    .prepare(
      "SELECT rowid AS seq FROM terns WHERE tenant_id = ? AND thread_id = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?",
    )
    .get(tenantId, threadId, keepLatest);
  return row === undefined ? 0 : Position.parse(row).seq;
}

const Due = z.object({ seq: z.number(), run_id: z.string().nullable() });

/** The ended Turns of the thread at or below `limit`, oldest first: what a prune may remove. */
const dueOf = (db: DatabaseSync, tenantId: string, threadId: string, limit: number) =>
  db
    .prepare(
      `SELECT rowid AS seq, run_id FROM terns WHERE tenant_id = ? AND thread_id = ? AND rowid <= ?
       AND status IN (${placeholders(ENDED_STATUSES.length)}) ORDER BY rowid`,
    )
    .all(tenantId, threadId, limit, ...ENDED_STATUSES)
    .map((row) => Due.parse(row));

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

export function pruneMethods(
  db: DatabaseSync,
  log: StatusLog,
  served: ServedStatements = AT_ONCE,
): Pick<TurnStore, "pruneThreadTurns"> {
  return {
    pruneThreadTurns: async (tenantId, threadId, keepLatest, compactions = [], isPinned) => {
      if (!Number.isInteger(keepLatest) || keepLatest < 1)
        throw new RangeError("keepLatest is a whole number from 1");
      // a Turn a compaction has not summarised yet is still to be read by it: never removed
      const limit = await served(() =>
        Math.min(
          olderThanNewest(db, tenantId, threadId, keepLatest),
          ...compactions.map((memory) => coveredBy(db, tenantId, threadId, memory)),
        ),
      );
      const due = await served(() => dueOf(db, tenantId, threadId, limit));
      let total = 0;
      for (const { seq, run_id: runId } of due) {
        // a Turn something else still reads its outcome from (an A2A task not settled) is kept
        if (runId !== null && (await isPinned?.({ tenantId, rootExecutionId: runId }))) continue;
        total += await served(() => removed(db, tenantId, threadId, { seq, runId }));
      }
      // the status history of an active thread grows by two rows a run: it keeps what the Turns kept reach back to, and the
      // transition into the state it was in then, so its last row is never removed
      await served(() => {
        const since = oldestStart(db, tenantId, threadId);
        return since === undefined ? 0 : log.trimmed({ tenantId, threadId }, since);
      });
      return total;
    },
  };
}
