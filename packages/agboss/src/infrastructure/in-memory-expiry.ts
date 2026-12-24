import type { InMemoryDatabase } from "./in-memory-database.js";

/** What the in-memory stores remove when its time has come: the fenced effects and the outbound calls. */

/** Whether an expiry (ms; `null` = never) has come at `now`: `null` never has. */
const isDue = (expiresAt: number | null | undefined, now: number): boolean =>
  typeof expiresAt === "number" && expiresAt <= now;

/**
 * The later of two expiries (ms; `null` = never, which is later than any date): what a scope's
 * mark keeps when another key is written under it.
 */
export const laterExpiry = (
  known: number | null | undefined,
  given: number | null,
): number | null =>
  known === undefined ? given : known === null || given === null ? null : Math.max(known, given);

/**
 * The fenced effects' expiry: their results and marks whose `expiresAt` has come at `now` (ms); the
 * rows removed. A tree's cancel mark is never pruned (#1117): it is on the lease row, kept as the
 * lease rows are.
 */
export function prunedFencedAt(database: InMemoryDatabase, now: number): number {
  const { fencedEffectMarks: marks, fencedEffectResults: results } = database;
  let removed = 0;
  for (const [row, stored] of results)
    if (isDue(stored.expiresAt, now)) {
      results.delete(row);
      removed += 1;
    }
  for (const [scope, mark] of marks)
    if (isDue(mark.expiresAt, now)) {
      marks.delete(scope);
      removed += 1;
    }
  return removed;
}

/**
 * The outbound calls' expiry: the intents that ended and whose `expiresAt` has come at `now` (ms);
 * never a pending one (it has none), no cancel mark (#1117). The intents removed.
 */
export function prunedCallsAt(database: InMemoryDatabase, now: number): number {
  let removed = 0;
  for (const [row, expiresAt] of database.outboundCallExpiries)
    if (isDue(expiresAt, now)) {
      database.outboundCalls.delete(row);
      database.outboundCallOrder.delete(row);
      database.outboundCallExpiries.delete(row);
      removed += 1;
    }
  return removed;
}
