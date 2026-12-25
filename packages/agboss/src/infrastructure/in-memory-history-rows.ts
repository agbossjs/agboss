import type { ExecutionHistoryRecord } from "./execution-history-types.js";

/** Reads and the sweep of the history kept in memory, split from `execution-history.repository.ts`. */

type Rows = Map<string, ExecutionHistoryRecord>;

/** Oldest start first; one start: by execution id. */
const byStart = (left: ExecutionHistoryRecord, right: ExecutionHistoryRecord): number =>
  left.startedAt.localeCompare(right.startedAt) ||
  left.executionId.localeCompare(right.executionId);

/** A copy of a kept record. */
export const copyOf = (record: ExecutionHistoryRecord): ExecutionHistoryRecord =>
  structuredClone(record);

/** The records that match, oldest start first, copies. */
export const recordsWhere = (
  rows: Rows,
  matches: (record: ExecutionHistoryRecord) => boolean,
): ExecutionHistoryRecord[] => [...rows.values()].filter(matches).sort(byStart).map(copyOf);

/** Removes what ended before `cutoff`, or before its workflow's own, and gives the number removed. */
export function removedExpired(
  rows: Rows,
  cutoff: Date,
  cutoffsByWorkflow?: ReadonlyMap<string, Date>,
): number {
  let removed = 0;
  for (const [key, { endedAt, workflow }] of rows) {
    if (endedAt === undefined) continue;
    const ended = Date.parse(endedAt);
    const own = cutoffsByWorkflow?.get(workflow.name);
    if (ended < cutoff.getTime() || (own !== undefined && ended < own.getTime()))
      removed += Number(rows.delete(key));
  }
  return removed;
}
