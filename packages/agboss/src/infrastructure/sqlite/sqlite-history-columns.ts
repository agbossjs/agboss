import type { ExecutionHistoryRecord } from "../execution-history.repository.js";
import {
  routeSignatureOf,
  startedMillisecondsOf,
  type ExecutionHistorySearch,
} from "../execution-history-search.js";

/** The columns of `execution_history` beside the record's JSON, and the `WHERE` of a search over them (#1030, #865). */

/** The columns a record is found by, beside its JSON. */
export const columnsOf = (record: ExecutionHistoryRecord): readonly (string | number | null)[] => [
  record.tenantId,
  record.executionId,
  record.threadId,
  record.startedAt,
  startedMillisecondsOf(record.startedAt),
  record.endedAt ?? null,
  record.workflow.name,
  routeSignatureOf(record.path),
  record.status,
  record.feedback.length,
  record.anomalies.length,
  record.payloadCompacted === true ? 1 : 0,
  JSON.stringify(record),
];

/** The `WHERE` of a search (without its cursor) and its parameters. */
export function whereOf(search: ExecutionHistorySearch): {
  readonly clauses: string[];
  readonly parameters: (string | number)[];
} {
  const clauses = ["started_ms >= ?", "started_ms < ?"];
  const parameters: (string | number)[] = [search.from.getTime(), search.to.getTime()];
  const add = (clause: string, ...values: (string | number)[]): void => {
    clauses.push(clause);
    parameters.push(...values);
  };
  if (search.tenantId !== undefined) add("tenant_id = ?", search.tenantId);
  if (search.workflow !== undefined) add("workflow = ?", search.workflow);
  if (search.routeSignature !== undefined) add("route = ?", search.routeSignature);
  if (search.status !== undefined)
    add(`status IN (${search.status.map(() => "?").join(", ")})`, ...search.status);
  if (search.hasFeedback !== undefined)
    add(search.hasFeedback ? "feedback_count > 0" : "feedback_count = 0");
  if (search.hasAnomaly !== undefined)
    add(search.hasAnomaly ? "anomaly_count > 0" : "anomaly_count = 0");
  return { clauses, parameters };
}
