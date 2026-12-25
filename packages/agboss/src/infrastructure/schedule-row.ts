import type {
  OpenReservation,
  FireToReserve,
  ReservedFire,
  RunToName,
  ScheduleBuild,
  ScheduleClaimOptions,
  ScheduleEvaluation,
  ScheduleNext,
  ScheduleRecord,
  WholeScheduleNext,
} from "./schedule-store-types.js";

/**
 * How a schedule's row moves (#1615), as pure functions both built-in stores apply inside their one atomic step: what a
 * claim, a reservation, a commit, a pause and an erasure make of a row; a declaration is in `schedule-declared-row.ts`.
 * Whoever writes a row moves its token, but for the holder of the claim until its commit: so a holder whose token is no longer
 * the row's writes nothing over a pause. A reservation and its giving up do not move it: the token is no revision of the row.
 */

/** A row: the record and whose turn it is to evaluate it. */
export interface ScheduleRow {
  readonly record: ScheduleRecord;
  /** Counted up by every write that is not the claim holder's own: a holder of an older one writes nothing. */
  readonly token: number;
  readonly claimedBy?: string | undefined;
  readonly claimedUntil?: Date | undefined;
}

const isActive = ({ isEnabled, isPaused, erasedAt }: ScheduleRecord): boolean =>
  isEnabled && !isPaused && erasedAt === undefined;

/** Behind every slot that has come: the look at a buffered slot, which waits for an execution to end. */
const LAST = Number.POSITIVE_INFINITY;

/**
 * Since when it has something to do, seen at `now`; `undefined` = nothing. An open reservation is settled whatever became of
 * the schedule since, once it is not held for a pause to end.
 */
function dueSince(record: ScheduleRecord, now: Date): number | undefined {
  const { reserved, passedSlotAt, nextFireAt, bufferedSlotAt } = record;
  if (reserved?.isHeld === false) return reserved.slotAt.getTime();
  if (!isActive(record)) return undefined;
  if (passedSlotAt !== undefined) return passedSlotAt.getTime();
  if (nextFireAt !== undefined && nextFireAt.getTime() <= now.getTime())
    return nextFireAt.getTime();
  return bufferedSlotAt === undefined ? undefined : LAST;
}

/**
 * Whether it waits for a worker at `now`. A slot buffered behind an execution does not: there is nothing to do before that
 * one ends, and a worker is running it.
 */
export function isWaiting(record: ScheduleRecord, now: Date): boolean {
  const since = dueSince(record, now);
  return since !== undefined && (since !== LAST || record.activeExecutionId === undefined);
}

/** Whether the row is this very build's. */
export const isBuiltBy = (record: ScheduleRecord, build: ScheduleBuild | undefined): boolean =>
  record.build?.buildId === build?.buildId && record.build?.buildSequence === build?.buildSequence;

/** Whether the claimer may take it: something to do, declared by its own build, and nobody else's claim is running. */
export const isClaimable = (
  { record, claimedUntil }: ScheduleRow,
  { build, except = [] }: Pick<ScheduleClaimOptions, "build" | "except">,
  now: Date,
): boolean =>
  dueSince(record, now) !== undefined &&
  !except.includes(record.schedule) &&
  isBuiltBy(record, build) &&
  (claimedUntil === undefined || claimedUntil.getTime() <= now.getTime());

/** The longest due first, those with a buffered slot alone last; the name decides between two of one instant. */
export const byDueTime =
  (now: Date) =>
  (a: ScheduleRow, b: ScheduleRow): number => {
    const [first = LAST, second = LAST] = [dueSince(a.record, now), dueSince(b.record, now)];
    if (first !== second) return first < second ? -1 : 1;
    return a.record.schedule < b.record.schedule ? -1 : 1;
  };

export const claimedRow = (
  row: ScheduleRow,
  { instanceId, holdFor }: ScheduleClaimOptions,
  now: Date,
): ScheduleRow => ({
  record: row.record,
  token: row.token + 1,
  claimedBy: instanceId,
  claimedUntil: new Date(now.getTime() + holdFor(row.record.schedule)),
});

const isSameFire = (a: ReservedFire, b: ReservedFire): boolean =>
  a.executionId === b.executionId && a.slotAt.getTime() === b.slotAt.getTime();

/** The reserved fire that keeps `fire` from being reserved: another one, or this very one once it was given up. */
export const openReservation = (
  { record: { reserved } }: ScheduleRow,
  fire: ReservedFire,
): OpenReservation | undefined =>
  reserved === undefined || (isSameFire(reserved, fire) && !reserved.isGivenUp)
    ? undefined
    : reserved;

/** Every field said: one that is not there is written as none. */
const wholeNextOf = ({ nextFireAt, nextSlotAt, search }: ScheduleNext): WholeScheduleNext => ({
  nextFireAt,
  nextSlotAt,
  search,
});

/** The row with the slot about to fire; `undefined` when it may fire nothing. */
export const reservedRow = (
  row: ScheduleRow,
  { slotAt, executionId, skipped = {}, uncounted, next }: FireToReserve,
): ScheduleRow | undefined => {
  const { record } = row;
  if (!isActive(record)) return undefined;
  // the same fire again: what its first look wrote stands
  if (record.reserved !== undefined) return row;
  const reserved = {
    ...{ slotAt, executionId, tenantId: record.tenantId, skipped, uncounted },
    ...{ isHeld: false, isGivenUp: false },
  };
  const at = next === undefined ? {} : wholeNextOf(next);
  return { ...row, record: { ...record, ...at, reserved } };
};

/** Whether the evaluation says what came of the reserved fire: its slot fired, under whichever id, or it was given up. */
export const settlesReservation = (
  { record: { reserved } }: ScheduleRow,
  { fired, givenUp }: ScheduleEvaluation,
): boolean =>
  reserved === undefined ||
  fired?.slotAt.getTime() === reserved.slotAt.getTime() ||
  (givenUp !== undefined && isSameFire(givenUp, reserved));

/** Whose fire it is: the reservation's tenant, or the schedule's. */
export const tenantOfFire = (
  { record: { reserved, tenantId } }: ScheduleRow,
  { slotAt }: Pick<ReservedFire, "slotAt">,
): string => (reserved?.slotAt.getTime() === slotAt.getTime() ? reserved.tenantId : tenantId);

/** The latest of the instants there are. */
const latestOf = (...instants: readonly (Date | undefined)[]): Date | undefined =>
  instants.reduce((latest, one) =>
    latest === undefined || (one !== undefined && one > latest) ? one : latest,
  );

/** The row an evaluation leaves: its claim over, its reservation settled, what it does not name read. */
export function evaluatedRow(row: ScheduleRow, evaluation: ScheduleEvaluation): ScheduleRow {
  const { nextFireAt, nextSlotAt, search, passedSlotAt, activeExecutionId } = evaluation;
  const { bufferedSlotAt, resumed, lastSlotAt, fired } = evaluation;
  return {
    token: row.token + 1,
    record: {
      ...row.record,
      ...{ nextFireAt, nextSlotAt, search, passedSlotAt, activeExecutionId, bufferedSlotAt },
      ...{ reserved: undefined, resumed },
      passedRest: passedSlotAt === undefined ? undefined : row.record.passedRest,
      // it never goes back: whoever plans after it, a slot looked at is not looked at again
      lastSlotAt: latestOf(row.record.lastSlotAt, lastSlotAt, fired?.slotAt),
      lastFiredAt: latestOf(row.record.lastFiredAt, fired?.firedAt),
    },
  };
}

export const pausedRow = (
  { record, token }: ScheduleRow,
  pauseReason: string | undefined,
): ScheduleRow => ({
  token: token + 1,
  record: { ...record, isPaused: true, pauseReason },
});

/** The row that names a run no slot started, in the place of the one that is over; `undefined` when it is not that row any more. */
export const activeNamedRow = (
  { record, token }: ScheduleRow,
  { tenantId, executionId, instead }: RunToName,
): ScheduleRow | undefined =>
  record.tenantId === tenantId &&
  record.erasedAt === undefined &&
  record.activeExecutionId === instead
    ? { token: token + 1, record: { ...record, activeExecutionId: executionId } }
    : undefined;

/** The row whose reserved fire was given up: the claim goes on, for its holder has the execution to cancel. */
export const givenUpRow = (row: ScheduleRow): ScheduleRow | undefined => {
  const { record } = row;
  return record.reserved === undefined
    ? undefined
    : { ...row, record: { ...record, reserved: { ...record.reserved, isGivenUp: true } } };
};

/** The row of a paused schedule whose reserved fire waits for the pause to end; `undefined` when there is none to hold. */
export const heldRow = ({ record, token }: ScheduleRow): ScheduleRow | undefined =>
  record.isPaused && record.reserved?.isGivenUp === false
    ? { token: token + 1, record: { ...record, reserved: { ...record.reserved, isHeld: true } } }
    : undefined;

/** Where a schedule goes on after a pause: a dormant one looks at its calendar again, at once. */
const wokenAt = (record: ScheduleRecord, at: Date): ScheduleNext =>
  record.isEnabled && record.nextFireAt === undefined ? { nextFireAt: at } : {};

/** The row of a lifted pause: the next evaluation reads `resumed`, and settles what was held. */
export const resumedRow = (
  { record, token }: ScheduleRow,
  at: Date,
  catchesUp: boolean,
): ScheduleRow => ({
  token: token + 1,
  record: {
    ...{ ...record, ...wokenAt(record, at), isPaused: false, pauseReason: undefined },
    ...(record.reserved === undefined ? {} : { reserved: { ...record.reserved, isHeld: false } }),
    // a disabled schedule has no slots to skip or to catch up with
    resumed: record.isEnabled ? { at, catchesUp } : undefined,
  },
});

/** A reservation for the erased tenant is over with it; another tenant's stays, to be settled. */
const reservedAfter = (
  { reserved }: ScheduleRecord,
  tenantId: string,
): OpenReservation | undefined =>
  reserved === undefined || reserved.tenantId === tenantId
    ? undefined
    : { ...reserved, isHeld: false };

/**
 * The row after its tenant's erasure: paused for good, nothing left to fire, whoever was evaluating it stopped. A schedule
 * that moved away loses what it had reserved for the tenant. `undefined` = as it is: an erasure asked again changes nothing.
 */
export function erasedRow(
  { record, token }: ScheduleRow,
  tenantId: string,
  erasedAt: Date,
): ScheduleRow | undefined {
  const reserved = reservedAfter(record, tenantId);
  if (record.tenantId !== tenantId)
    return record.reserved?.tenantId === tenantId
      ? { token: token + 1, record: { ...record, reserved } }
      : undefined;
  if (record.erasedAt !== undefined) return undefined;
  return {
    token: token + 1,
    record: {
      ...{ ...record, isPaused: true, pauseReason: undefined, erasedAt, reserved },
      ...{ nextFireAt: undefined, nextSlotAt: undefined, search: undefined },
      ...{ passedSlotAt: undefined, passedRest: undefined, bufferedSlotAt: undefined },
      ...{ activeExecutionId: undefined, resumed: undefined },
    },
  };
}
