import type {
  ReservedFire,
  ScheduleBuild,
  ScheduleClaimOptions,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleRecord,
} from "./schedule-store-types.js";

/**
 * How a schedule's row moves (#1615), as pure functions both built-in stores apply inside their one atomic step: what a
 * definition, a claim, a reservation, a commit, a pause and an erasure make of a row.
 */

/** A row: the record and whose turn it is to evaluate it. */
export interface ScheduleRow {
  readonly record: ScheduleRecord;
  /** Counted up by every claim, changed definition and erasure: a holder of an older one writes nothing. */
  readonly token: number;
  readonly claimedBy?: string | undefined;
  readonly claimedUntil?: Date | undefined;
}

/** Whether a build may write a row another build wrote: never over a higher sequence, nor without one over one that has it. */
const mayWrite = (own: ScheduleBuild | undefined, stored: ScheduleBuild | undefined): boolean =>
  stored === undefined || (own !== undefined && own.buildSequence >= stored.buildSequence);

const freshRow = (
  application: string,
  definition: ScheduleDefinition,
  build: ScheduleBuild | undefined,
  token: number,
): ScheduleRow => ({ record: { application, ...definition, isPaused: false, build }, token });

/** Whether the declaration says something else than the row: the evaluation under way is of the old one. */
const isChanged = (record: ScheduleRecord, next: ScheduleDefinition): boolean =>
  record.cadence !== next.cadence ||
  record.timeZone !== next.timeZone ||
  record.isEnabled !== next.isEnabled ||
  record.workflow !== next.workflow ||
  record.start !== next.start ||
  record.tenantId !== next.tenantId ||
  record.overlapPolicy !== next.overlapPolicy;

/** The slots of the row are no longer the declaration's: its next one is counted anew. */
const isRetimed = (record: ScheduleRecord, next: ScheduleDefinition): boolean =>
  record.cadence !== next.cadence || record.timeZone !== next.timeZone || !record.isEnabled;

/**
 * The row a build's declaration leaves; `undefined` = as it is. An operator's pause, the active execution, the buffered slot
 * and a reservation stay. A schedule that moves to another tenant starts anew but for the pause: what ran is the old tenant's.
 */
export function declaredRow(
  application: string,
  stored: ScheduleRow | undefined,
  definition: ScheduleDefinition,
  build: ScheduleBuild | undefined,
): ScheduleRow | undefined {
  if (stored === undefined) return freshRow(application, definition, build, 0);
  const { record } = stored;
  if (!mayWrite(build, record.build)) return undefined;
  if (record.tenantId !== definition.tenantId) {
    const fresh = freshRow(application, definition, build, stored.token + 1);
    if (record.erasedAt !== undefined) return fresh;
    const { isPaused, pauseReason } = record;
    return { ...fresh, record: { ...fresh.record, isPaused, pauseReason } };
  }
  if (record.erasedAt !== undefined) return undefined;
  const nextFireAt = isRetimed(record, definition) ? definition.nextFireAt : record.nextFireAt;
  const next: ScheduleRecord = { ...record, ...definition, nextFireAt, build };
  return isChanged(record, definition)
    ? { record: next, token: stored.token + 1 }
    : { ...stored, record: next };
}

/** The row of a schedule the build no longer declares; `undefined` = as it is. */
export const removedRow = (
  stored: ScheduleRow,
  build: ScheduleBuild | undefined,
): ScheduleRow | undefined =>
  mayWrite(build, stored.record.build) && stored.record.isEnabled
    ? { record: { ...stored.record, isEnabled: false, build }, token: stored.token + 1 }
    : undefined;

const isActive = ({ isEnabled, isPaused, erasedAt }: ScheduleRecord): boolean =>
  isEnabled && !isPaused && erasedAt === undefined;

/** Whether it has something to do at `now`: a slot that is due, one it buffered, or a fire it did not finish. */
export const isDueAt = (record: ScheduleRecord, now: Date): boolean =>
  isActive(record) &&
  ((record.nextFireAt !== undefined && record.nextFireAt.getTime() <= now.getTime()) ||
    record.bufferedSlotAt !== undefined ||
    record.reserved !== undefined);

/** Whether the claimer may take it: due, declared by its own build, and nobody else's claim is running. */
export const isClaimable = (
  { record, claimedUntil }: ScheduleRow,
  { build, now }: Pick<ScheduleClaimOptions, "build" | "now">,
): boolean =>
  isDueAt(record, now) &&
  record.build?.buildId === build?.buildId &&
  record.build?.buildSequence === build?.buildSequence &&
  (claimedUntil === undefined || claimedUntil.getTime() <= now.getTime());

/** The longest due first; the name decides between two of one instant. */
export const byDueTime = (a: ScheduleRow, b: ScheduleRow): number =>
  (a.record.nextFireAt?.getTime() ?? 0) - (b.record.nextFireAt?.getTime() ?? 0) ||
  (a.record.schedule < b.record.schedule ? -1 : 1);

export const claimedRow = (row: ScheduleRow, options: ScheduleClaimOptions): ScheduleRow => ({
  record: row.record,
  token: row.token + 1,
  claimedBy: options.instanceId,
  claimedUntil: options.until,
});

/** The row with the slot about to fire; `undefined` when it was paused or disabled since. */
export const reservedRow = (row: ScheduleRow, fire: ReservedFire): ScheduleRow | undefined =>
  isActive(row.record) ? { ...row, record: { ...row.record, reserved: fire } } : undefined;

/** The row an evaluation leaves: its claim released, its reservation over. */
export function evaluatedRow(row: ScheduleRow, evaluation: ScheduleEvaluation): ScheduleRow {
  const { nextFireAt, activeExecutionId, bufferedSlotAt, fired } = evaluation;
  return {
    token: row.token,
    record: {
      ...row.record,
      nextFireAt,
      activeExecutionId,
      bufferedSlotAt,
      reserved: undefined,
      lastSlotAt: evaluation.lastSlotAt ?? row.record.lastSlotAt,
      lastFiredAt: fired?.firedAt ?? row.record.lastFiredAt,
    },
  };
}

export const pausedRow = (
  row: ScheduleRow,
  isPaused: boolean,
  pauseReason: string | undefined,
): ScheduleRow => ({ ...row, record: { ...row.record, isPaused, pauseReason } });

/**
 * The row of an erased tenant: paused for good, nothing left to fire, whoever was evaluating it stopped; `undefined` when it
 * was erased before — an erasure asked again changes nothing.
 */
export const erasedRow = (row: ScheduleRow, erasedAt: Date): ScheduleRow | undefined =>
  row.record.erasedAt !== undefined
    ? undefined
    : {
        token: row.token + 1,
        record: {
          ...row.record,
          isPaused: true,
          pauseReason: undefined,
          nextFireAt: undefined,
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
          reserved: undefined,
          erasedAt,
        },
      };
