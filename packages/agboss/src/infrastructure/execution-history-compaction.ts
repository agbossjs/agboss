import {
  ExecutionHistoryStatus,
  type ExecutionAnomalyMark,
  type ExecutionHistoryRecord,
} from "./execution-history.repository.js";

/**
 * Payload compaction of the execution history (#865): which kept records may be stripped, and what a
 * stripped record is. `ExecutionHistoryRepository.compactPayloadsBefore` is the store's atomic
 * application of both.
 */

/** The statuses of an execution that ended: only these are compacted. */
export const isEnded = (status: ExecutionHistoryStatus): boolean =>
  status === ExecutionHistoryStatus.Finished ||
  status === ExecutionHistoryStatus.Failed ||
  status === ExecutionHistoryStatus.Stopped ||
  status === ExecutionHistoryStatus.Cancelled;

/** The ended statuses, for a store's own query (a function: the enum is read when it is called). */
export const endedStatuses = (): readonly ExecutionHistoryStatus[] =>
  Object.values(ExecutionHistoryStatus).filter(isEnded);

/**
 * Whether a payload compaction may strip the record (#865): it ended before `cutoff`, nobody gave
 * feedback on it, nothing marked it an anomaly, and it is not compacted yet. A record that rests or
 * runs is never stripped.
 */
export const isCompactable = (record: ExecutionHistoryRecord, cutoff: Date): boolean =>
  record.payloadCompacted !== true &&
  isEnded(record.status) &&
  record.endedAt !== undefined &&
  Date.parse(record.endedAt) < cutoff.getTime() &&
  record.feedback.length === 0 &&
  record.anomalies.length === 0;

/**
 * The record with its heavy payloads stripped (#865): what stays is what a score, a cluster or a
 * cost report reads — ids, status, times, workflow, path, spend, errors, finish, `feedback`,
 * `anomalies`, `origin`. `payloadCompacted` is set.
 */
export const compactedRecordOf = (record: ExecutionHistoryRecord): ExecutionHistoryRecord => {
  const kept = { ...record };
  delete kept.output;
  delete kept.auditLog;
  delete kept.outboundCalls;
  return {
    ...kept,
    input: null,
    scope: [],
    outdatedValues: [],
    children: [],
    pauses: [],
    compensations: [],
    toolCalls: [],
    retrievals: [],
    steps: [],
    contexts: { tenant: {}, execution: {} },
    payloadCompacted: true,
  };
};

/** The record with `mark` added; the same record when it has the mark's code already (#865). */
export const markedRecordOf = (
  record: ExecutionHistoryRecord,
  mark: ExecutionAnomalyMark,
): ExecutionHistoryRecord =>
  record.anomalies.some((one) => one.code === mark.code)
    ? record
    : { ...record, anomalies: [...record.anomalies, mark] };

/** Compacts, in place, up to `limit` records of `rows` that `isCompactable` allows; how many (#865). */
export function compactRecords(
  rows: Map<string, ExecutionHistoryRecord>,
  cutoff: Date,
  limit?: number,
): number {
  if (limit !== undefined && limit <= 0) return 0;
  let compacted = 0;
  for (const [key, record] of rows)
    if (isCompactable(record, cutoff)) {
      rows.set(key, compactedRecordOf(record));
      compacted += 1;
      if (limit !== undefined && compacted >= limit) break;
    }
  return compacted;
}
