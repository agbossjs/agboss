import type { Mutable } from "./chain-state.js";
import { monthOf, type QueryPayload } from "./records.js";

/**
 * What a query record may say of a run (#1468): an `open` is signed before a hidden case runs, the budget counts the ids opened,
 * and a `close` follows an open of the same run, set and month — a close in the month after the open is still that month's run.
 */

export const NOT_IN_FORCE = "a query of a set that is not in force";

/** What is wrong with an `open`: its month is not the month of its time, or the run was opened (or closed) before. */
function openProblem(record: QueryPayload, state: Mutable): string | undefined {
  if (record.month !== monthOf(record.timestamp)) return "the month is not the month of the time";
  return state.open.has(record.queryId) || state.closed.has(record.queryId)
    ? "the query was opened before"
    : undefined;
}

/** What is wrong with a query record against the suite's state so far; none when it may follow it. */
export function queryProblem(record: QueryPayload, state: Mutable): string | undefined {
  if (!state.sets.has(record.holdoutReference)) return NOT_IN_FORCE;
  if (record.phase === "open") return openProblem(record, state);
  const opened = state.open.get(record.queryId);
  return opened?.reference === record.holdoutReference && opened.month === record.month
    ? undefined
    : "a close with no matching open";
}

/** Applies a query record to the suite's state. */
export function applyQuery(record: QueryPayload, state: Mutable): void {
  if (record.phase === "open") {
    state.open.set(record.queryId, { reference: record.holdoutReference, month: record.month });
    const ids = state.queries.get(record.month) ?? new Set<string>();
    ids.add(record.queryId);
    state.queries.set(record.month, ids);
    return;
  }
  state.open.delete(record.queryId);
  state.closed.add(record.queryId);
  state.runs.push({
    reference: record.holdoutReference,
    at: Date.parse(record.timestamp),
    verdict: record.verdict,
  });
}
