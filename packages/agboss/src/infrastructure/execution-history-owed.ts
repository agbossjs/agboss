import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type OwedEffect,
  type OwedEffectsReport,
} from "./execution-history-types.js";

/** Whether an execution of this status has not ended. */
const isUnder = (status: ExecutionHistoryStatus): boolean =>
  status === ExecutionHistoryStatus.Running || status === ExecutionHistoryStatus.Paused;

/** How many owed effects a record names. */
const OWED_MAX = 50;

/** The effects of `next` that `known` does not name yet: two of one name in one execution are two. */
function newIn(known: readonly OwedEffect[], next: readonly OwedEffect[]): readonly OwedEffect[] {
  const idOf = ({ name, executionId }: OwedEffect): string => JSON.stringify([name, executionId]);
  const rest = known.map(idOf);
  return next.filter((effect) => {
    const place = rest.indexOf(idOf(effect));
    if (place >= 0) rest.splice(place, 1);
    return place < 0;
  });
}

/** What all the waits of a tree name: one that two of them wait for (a child, and its parent's whole tree) counts once. */
function namedBy(reports: readonly OwedEffectsReport[]): readonly OwedEffect[] {
  const named: OwedEffect[] = [];
  for (const { effects } of reports) named.push(...newIn(named, effects));
  return named.slice(0, OWED_MAX);
}

const isSameWait = (one: OwedEffectsReport, other: OwedEffectsReport): boolean =>
  one.leaseExecutionId === other.leaseExecutionId && one.waitsFor === other.waitsFor;

/**
 * The record with one wait's owed effects in it (#1850), in place of what that wait said before; `undefined` when nothing may be
 * written: the execution has ended, or a later holder of the same lease has reported already. The first report of a later
 * holder drops all the earlier one's. An empty report stays for its token, so that an earlier holder puts nothing back; a
 * `save` empties them all (`reportsAfterSave`).
 */
export function owedRecordOf(
  record: ExecutionHistoryRecord,
  report: OwedEffectsReport,
): ExecutionHistoryRecord | undefined {
  const { status, owedEffectReports = [] } = record;
  if (!isUnder(status)) return undefined;
  const ofLease = owedEffectReports.filter(
    (one) => one.leaseExecutionId === report.leaseExecutionId,
  );
  if (ofLease.some((one) => one.token > report.token)) return undefined;
  const kept = owedEffectReports.filter(
    (one) =>
      one.leaseExecutionId !== report.leaseExecutionId ||
      // an empty one of this token says no more than the report below
      (one.token === report.token && one.effects.length > 0 && !isSameWait(one, report)),
  );
  const reports = [...kept, { ...report, effects: report.effects.slice(0, OWED_MAX) }];
  const owedEffects = namedBy(reports);
  const next = { ...record, owedEffectReports: reports };
  delete next.owedEffects;
  return owedEffects.length === 0 ? next : { ...next, owedEffects };
}

/**
 * What a `save` keeps of the reports the row holds: nothing once the execution has ended, else the last token of each lease —
 * no longer an effect — so that a holder that lost its lease before the save puts nothing back after it.
 */
export function reportsAfterSave(
  { status }: ExecutionHistoryRecord,
  reports: readonly OwedEffectsReport[] | undefined,
): Pick<ExecutionHistoryRecord, "owedEffectReports"> {
  if (reports === undefined || !isUnder(status)) return {};
  const last = new Map<string, OwedEffectsReport>();
  for (const report of reports) {
    const known = last.get(report.leaseExecutionId);
    if (known === undefined || known.token < report.token)
      last.set(report.leaseExecutionId, report);
  }
  return { owedEffectReports: [...last.values()].map((report) => ({ ...report, effects: [] })) };
}

/** The record as an application reads it: without what the stores compare. */
export function withoutReports(record: ExecutionHistoryRecord): ExecutionHistoryRecord {
  const { owedEffectReports, ...shown } = record;
  return owedEffectReports === undefined ? record : shown;
}
