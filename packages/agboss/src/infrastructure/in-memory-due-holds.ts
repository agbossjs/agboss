import { treeOfKey, type InMemoryDatabase } from "./in-memory-database.js";
import { demandRecordsOf, isAsked } from "./in-memory-wake-clauses.js";
import type { DemandQuery } from "./wake-demand.js";

/** `ExecutionLeaseRepository.countDueHoldActions` of the in-memory lease store (#786), as `sqlite/sqlite-wake-demand.ts` counts them. */
export function dueHoldActionsIn(
  database: InMemoryDatabase,
  now: Date,
  query: DemandQuery,
): number {
  const records = demandRecordsOf(database);
  return [...database.treeFences].filter(([key, { hold, holdActionAt, erasedAt }]) => {
    if (hold?.liftAt !== null || erasedAt !== undefined) return false;
    if (typeof holdActionAt !== "number" || holdActionAt > now.getTime()) return false;
    const tree = treeOfKey(key);
    const record = records.recordOf(tree);
    return record !== undefined && isAsked(records, tree, record, query);
  }).length;
}
