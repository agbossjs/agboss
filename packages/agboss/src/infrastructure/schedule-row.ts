import type {
  ReservedFire,
  ScheduleBuild,
  ScheduleClaimOptions,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleRecord,
  ScheduleResumption,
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

/** Who declares, and what it knows. */
export interface Declarer {
  readonly application: string;
  readonly build: ScheduleBuild | undefined;
  /** The builds of a higher sequence without a live worker: their rows are the declarer's to take. */
  readonly rolledBack: readonly ScheduleBuild[];
  readonly now: Date;
}

const isSameBuild = (a: ScheduleBuild, b: ScheduleBuild): boolean =>
  a.buildId === b.buildId && a.buildSequence === b.buildSequence;

/** Whether the row's build stands above the declarer's: a higher sequence, or any where the declarer has none. */
const isAbove = (stored: ScheduleBuild, own: ScheduleBuild | undefined): boolean =>
  own === undefined || own.buildSequence < stored.buildSequence;

/** The build a row is taken over from; `undefined` when the declarer needs no takeover to write it. */
export const takenFrom = (
  { record }: ScheduleRow,
  { build }: Declarer,
): ScheduleBuild | undefined =>
  record.build !== undefined && isAbove(record.build, build) ? record.build : undefined;

/** Whether the declarer may write the row: its build's, a lower one's, or a rolled-back one's. */
const mayWrite = (row: ScheduleRow, declarer: Declarer): boolean => {
  const from = takenFrom(row, declarer);
  return (
    from === undefined ||
    (declarer.build !== undefined && declarer.rolledBack.some((gone) => isSameBuild(gone, from)))
  );
};

/** Whose the row is from here on, and from whom it was taken: the note stays while the same build declares it again. */
function ownership(
  row: ScheduleRow,
  declarer: Declarer,
): Pick<ScheduleRecord, "build" | "takeover"> {
  const { build, now: at } = declarer;
  const from = takenFrom(row, declarer);
  if (from !== undefined) return { build, takeover: { from, at } };
  const isOwn = row.record.build?.buildId === build?.buildId;
  return { build, takeover: isOwn ? row.record.takeover : undefined };
}

const freshRow = (
  { application, build }: Declarer,
  definition: ScheduleDefinition,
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
 * When the row is due next: as it was, or — a calendar that opens earlier under the same cadence — at the declaration's own
 * next slot, when that comes first and was not looked at yet.
 */
function nextOf(record: ScheduleRecord, { nextFireAt }: ScheduleDefinition): Date | undefined {
  if (nextFireAt === undefined) return record.nextFireAt;
  const isNew = record.lastSlotAt === undefined || nextFireAt > record.lastSlotAt;
  const isFirst = record.nextFireAt === undefined || nextFireAt < record.nextFireAt;
  return isNew && isFirst ? nextFireAt : record.nextFireAt;
}

/**
 * The row a build's declaration leaves; `undefined` = as it is. An operator's pause, the active execution, the buffered slot
 * and a reservation stay. A schedule that moves to another tenant starts anew but for the pause: what ran is the old
 * tenant's. An erased one starts anew: that its tenant may have schedules at all is the caller's to know.
 */
export function declaredRow(
  declarer: Declarer,
  stored: ScheduleRow | undefined,
  definition: ScheduleDefinition,
): ScheduleRow | undefined {
  if (stored === undefined) return freshRow(declarer, definition, 0);
  const { record } = stored;
  if (!mayWrite(stored, declarer)) return undefined;
  const owned = ownership(stored, declarer);
  if (record.erasedAt !== undefined || record.tenantId !== definition.tenantId) {
    const fresh = freshRow(declarer, definition, stored.token + 1);
    if (record.erasedAt !== undefined) return fresh;
    const { isPaused, pauseReason } = record;
    return { ...fresh, record: { ...fresh.record, ...owned, isPaused, pauseReason } };
  }
  const nextFireAt = isRetimed(record, definition)
    ? definition.nextFireAt
    : nextOf(record, definition);
  const next: ScheduleRecord = { ...record, ...definition, nextFireAt, ...owned };
  return isChanged(record, definition)
    ? { record: next, token: stored.token + 1 }
    : { ...stored, record: next };
}

/** The row of a schedule the build no longer declares; `undefined` = as it is. */
export const removedRow = (stored: ScheduleRow, declarer: Declarer): ScheduleRow | undefined =>
  mayWrite(stored, declarer) && stored.record.isEnabled
    ? {
        record: { ...stored.record, isEnabled: false, ...ownership(stored, declarer) },
        token: stored.token + 1,
      }
    : undefined;

const isActive = ({ isEnabled, isPaused, erasedAt }: ScheduleRecord): boolean =>
  isEnabled && !isPaused && erasedAt === undefined;

/** Whether it has something to do at `now`: a slot that is due, one it buffered, or a fire it did not finish. */
export const isDueAt = (record: ScheduleRecord, now: Date): boolean =>
  isActive(record) &&
  ((record.nextFireAt !== undefined && record.nextFireAt.getTime() <= now.getTime()) ||
    record.bufferedSlotAt !== undefined ||
    record.reserved !== undefined);

const isBuiltBy = (record: ScheduleRecord, build: ScheduleBuild | undefined): boolean =>
  record.build?.buildId === build?.buildId && record.build?.buildSequence === build?.buildSequence;

/** Whether the claimer may take it: due, declared by its own build, and nobody else's claim is running. */
export const isClaimable = (
  { record, claimedUntil }: ScheduleRow,
  { build, now, except = [] }: Pick<ScheduleClaimOptions, "build" | "now" | "except">,
): boolean =>
  isDueAt(record, now) &&
  !except.includes(record.schedule) &&
  isBuiltBy(record, build) &&
  (claimedUntil === undefined || claimedUntil.getTime() <= now.getTime());

/** The longest due first; the name decides between two of one instant. */
export const byDueTime = (a: ScheduleRow, b: ScheduleRow): number =>
  (a.record.nextFireAt?.getTime() ?? 0) - (b.record.nextFireAt?.getTime() ?? 0) ||
  (a.record.schedule < b.record.schedule ? -1 : 1);

export const claimedRow = (row: ScheduleRow, options: ScheduleClaimOptions): ScheduleRow => ({
  record: row.record,
  token: row.token + 1,
  claimedBy: options.instanceId,
  claimedUntil: options.until(row.record.schedule),
});

const isSameFire = (a: ReservedFire, b: ReservedFire): boolean =>
  a.executionId === b.executionId && a.slotAt.getTime() === b.slotAt.getTime();

/** The reserved fire that `fire` is not: it has to be finished or given up first. */
export const openReservation = (
  { record: { reserved } }: ScheduleRow,
  fire: ReservedFire,
): ReservedFire | undefined =>
  reserved === undefined || isSameFire(reserved, fire) ? undefined : reserved;

/** The row with the slot about to fire; `undefined` when it was paused or disabled since. */
export const reservedRow = (row: ScheduleRow, fire: ReservedFire): ScheduleRow | undefined =>
  isActive(row.record) ? { ...row, record: { ...row.record, reserved: fire } } : undefined;

/** Whether the evaluation says what came of the reserved fire: its slot fired, under whichever id, or it was given up. */
export const settlesReservation = (
  { record: { reserved } }: ScheduleRow,
  { fired, givenUp }: ScheduleEvaluation,
): boolean =>
  reserved === undefined ||
  fired?.slotAt.getTime() === reserved.slotAt.getTime() ||
  (givenUp !== undefined && isSameFire(givenUp, reserved));

/** The row an evaluation leaves: its claim released, its reservation over, the lifted pause read. */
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
      resumed: evaluation.resumed,
      lastSlotAt: evaluation.lastSlotAt ?? row.record.lastSlotAt,
      lastFiredAt: fired?.firedAt ?? row.record.lastFiredAt,
    },
  };
}

export const pausedRow = (row: ScheduleRow, pauseReason: string | undefined): ScheduleRow => ({
  ...row,
  record: { ...row.record, isPaused: true, pauseReason },
});

/** The row of a lifted pause: whoever was evaluating it stops, for it did not read `resumed`. */
export const resumedRow = (row: ScheduleRow, resumed: ScheduleResumption): ScheduleRow => ({
  token: row.token + 1,
  record: { ...row.record, isPaused: false, pauseReason: undefined, resumed },
});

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
          resumed: undefined,
          erasedAt,
        },
      };
