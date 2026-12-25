import { reportsAfterSave } from "./execution-history-owed.js";
import {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionSteerEntry,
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
  // what #1586 added (a record 0.1.3 kept has none): a compacted record keeps the minimal shape
  delete kept.actionCalls;
  delete kept.a2aCalls;
  delete kept.fileTranscripts;
  delete kept.graph;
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

/** Whether a directive's status is settled (#1529): anything but `Pending` never moves again. */
const isSettled = (entry: ExecutionSteerEntry): boolean =>
  entry.status !== ExecutionSteerStatus.Pending;

/** The fields of a directive's recording (#1529): who, for which agent and when — never what settled it. */
const recordingOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> => ({
  ...(entry.actor === undefined ? {} : { actor: entry.actor }),
  ...(entry.targetAgent === undefined ? {} : { targetAgent: entry.targetAgent }),
  ...(entry.createdAt === undefined ? {} : { createdAt: entry.createdAt }),
});

/** The defined fields of an entry: a write never blanks what another wrote. */
const definedOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> =>
  Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));

/**
 * The record with the directive `entry` merged by its `steerId` (#1529): appended when new; else the
 * recording's fields (actor, target, time) kept from whichever write had them, and the status and what
 * settled it taken from the incoming write only while the stored one is `Pending` — a settled directive
 * is never moved again, so a consumption that lands before its recording is not undone by it.
 */
export function steeredRecordOf(
  record: ExecutionHistoryRecord,
  entry: ExecutionSteerEntry,
): ExecutionHistoryRecord {
  const steers = record.steers ?? [];
  const found = steers.find((one) => one.steerId === entry.steerId);
  if (found === undefined) return { ...record, steers: [...steers, entry] };
  // a settled directive takes only the recording's fields it lacks: never another settlement's
  const merged: ExecutionSteerEntry = isSettled(found)
    ? { ...recordingOf(entry), ...definedOf(found), steerId: found.steerId, status: found.status }
    : { ...found, ...definedOf(entry) };
  return {
    ...record,
    steers: steers.map((one) => (one.steerId === entry.steerId ? merged : one)),
  };
}

/**
 * What a `save` writes over the stored row (#1030, #1529): the record, with what only the row holds kept —
 * its first `startedAt`, its feedback, its anomaly marks and its operators' directives, and the tokens of what was
 * reported as owed (#1850); the record as given when there is no row yet.
 */
export const savedOverStored = (
  record: ExecutionHistoryRecord,
  stored: ExecutionHistoryRecord | undefined,
): ExecutionHistoryRecord =>
  stored === undefined
    ? record
    : {
        ...record,
        startedAt: stored.startedAt,
        feedback: stored.feedback,
        anomalies: stored.anomalies,
        ...(stored.steers === undefined ? {} : { steers: stored.steers }),
        ...reportsAfterSave(record, stored.owedEffectReports),
      };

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
