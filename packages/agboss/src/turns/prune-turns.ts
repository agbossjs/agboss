import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { placeholders } from "./schema.js";
import type { TurnStore } from "./types.js";

/**
 * The sliding window of an active thread (#1661): a thread that never goes idle (a symbol's, one bar a minute) is
 * never reached by the idle sweep, so its finished Turns are pruned where they are written.
 */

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

export function pruneMethods(db: DatabaseSync): Pick<TurnStore, "pruneThreadTurns"> {
  return {
    pruneThreadTurns: (tenantId, threadId, keepLatest, compactions = []) => {
      if (!Number.isInteger(keepLatest) || keepLatest < 1)
        return Promise.reject(new RangeError("keepLatest is a whole number from 1"));
      // a Turn a compaction has not summarised yet is still to be read by it: never removed
      const limit = Math.min(
        olderThanNewest(db, tenantId, threadId, keepLatest),
        ...compactions.map((memory) => coveredBy(db, tenantId, threadId, memory)),
      );
      if (limit <= 0) return Promise.resolve(0);
      const args: SQLInputValue[] = [tenantId, threadId, limit, ...ENDED_STATUSES];
      const { changes } = db
        .prepare(
          `DELETE FROM terns WHERE tenant_id = ? AND thread_id = ? AND rowid <= ?
           AND status IN (${placeholders(ENDED_STATUSES.length)})`,
        )
        .run(...args);
      return Promise.resolve(Number(changes));
    },
  };
}
