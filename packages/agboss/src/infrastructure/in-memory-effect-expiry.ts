import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { erasedCallOf } from "./in-memory-outbound-call-rows.js";

/** The expiry of the two in-memory effect stores: what has come is removed, but a row marked for its undo is only emptied (#1621). */

/** Whether an expiry has come: at its very time too; `null` never. */
const isDue = (expiresAt: number | null, now: number): boolean =>
  expiresAt !== null && expiresAt <= now;

/**
 * The fenced effects' expiry: the results and marks whose `expiresAt` has come at `now` (ms), never one with none. The number
 * removed or emptied.
 */
export function prunedFencedAt(database: InMemoryDatabase, now: number): number {
  const { fencedEffectMarks: marks, fencedEffectResults: results } = database;
  let removed = 0;
  for (const [row, stored] of [...results])
    if (isDue(stored.expiresAt, now)) {
      if (stored.undoState === undefined || stored.isErased === true) results.delete(row);
      else results.set(row, { ...stored, result: "", expiresAt: null });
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
 * never a pending one (it has none), no cancel mark (#1117). The intents removed or emptied.
 */
export function prunedCallsAt(database: InMemoryDatabase, now: number): number {
  const { outboundCalls: calls, outboundCallExpiries: expiries } = database;
  let removed = 0;
  for (const [row, expiresAt] of [...expiries]) {
    if (!isDue(expiresAt, now)) continue;
    removed += 1;
    expiries.delete(row);
    const record = calls.get(row);
    const isErased = database.outboundCallScopes.get(row)?.isErased === true;
    if (record?.undoState !== undefined && !isErased) {
      calls.set(row, erasedCallOf(record));
      continue;
    }
    calls.delete(row);
    database.outboundCallOrder.delete(row);
  }
  return removed;
}

/** Removes expired audit-log rows of ended trees only; returns the number removed. */
export async function prunedAuditLogAt(
  database: InMemoryDatabase,
  cutoff: Date,
  isEnded: (tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
  }) => Promise<boolean>,
): Promise<number> {
  const rows = database.executionAuditLog;
  const expired = rows.filter((row) => Date.parse(row.occurredAt) < cutoff.getTime());
  const ended = new Map<string, boolean>();
  for (const { tenantId, rootExecutionId } of expired) {
    const key = treeKeyOf(tenantId, rootExecutionId);
    if (!ended.has(key)) ended.set(key, await isEnded({ tenantId, rootExecutionId }));
  }
  const gone = new Set(
    expired.filter((row) => ended.get(treeKeyOf(row.tenantId, row.rootExecutionId)) === true),
  );
  rows.splice(0, Infinity, ...rows.filter((row) => !gone.has(row)));
  return gone.size;
}
