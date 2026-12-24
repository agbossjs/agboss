import type {
  DroppedSlot,
  ScheduleDefinition,
  ScheduleNext,
  ScheduleRecord,
  WholeScheduleNext,
} from "./schedule-store-types.js";
import { ScheduleOverlapPolicy } from "../schedules/schedule-policies.js";
import { mayWrite, ownership, type Declarer } from "./schedule-ownership.js";
import {
  bufferedOf,
  droppedOf,
  latestDropped,
  leftBehind,
  openSlotOf,
  passedIn,
  passedOf,
  uncovered,
  type OpenSlots,
} from "./schedule-open-slots.js";
import { isBuiltBy, type ScheduleRow } from "./schedule-row.js";

/**
 * What a build's declaration makes of a schedule's row (#1615), as pure functions both built-in stores apply inside their
 * one atomic step. A slot that had come is never lost by it: the row keeps it for the next evaluation, or the declaration
 * says that it was dropped.
 */

/** The row a declaration leaves, and the slots it dropped on the way. */
export interface DeclaredRow {
  readonly row: ScheduleRow;
  readonly dropped: readonly DroppedSlot[];
}

/** Nothing to look at: a disabled schedule has no next slot, so that none of it seems missed when it is enabled again. */
const NOWHERE: WholeScheduleNext & Record<"passedSlotAt" | "passedRest", undefined> = {
  nextFireAt: undefined,
  nextSlotAt: undefined,
  search: undefined,
  passedSlotAt: undefined,
  passedRest: undefined,
};

/** Where a definition begins. */
const nextIn = (definition: ScheduleDefinition): WholeScheduleNext =>
  definition.isEnabled
    ? {
        nextFireAt: definition.nextFireAt,
        nextSlotAt: definition.nextSlotAt,
        search: definition.search,
      }
    : NOWHERE;

const freshRow = (
  { application, build }: Declarer,
  definition: ScheduleDefinition,
  token: number,
): ScheduleRow => ({
  record: { application, ...definition, ...nextIn(definition), isPaused: false, build },
  token,
});

/** The slots of an enabled schedule are taken anew: they are its own from the store's now on. */
const sinceNow = (
  { isEnabled }: ScheduleDefinition,
  now: Date,
): Pick<ScheduleRecord, "cadenceSince"> => (isEnabled ? { cadenceSince: now } : {});

/** The slots of the row are no longer the declaration's: its next one is counted anew. */
const isRetimed = (record: ScheduleRecord, next: ScheduleDefinition): boolean =>
  record.cadence !== next.cadence ||
  record.timeZone !== next.timeZone ||
  record.calendar !== next.calendar;

type Placed = ScheduleNext & Pick<ScheduleRecord, "passedSlotAt" | "passedRest" | "cadenceSince">;

/**
 * Whether the declaration's search, made anew under the same words, says that the calendar opens earlier than the row knows.
 * A dormant row begins to search again for another build only: this one's calendar said already that nothing is open.
 */
function opensEarlier(
  record: ScheduleRecord,
  next: ScheduleDefinition,
  isOtherBuild: boolean,
): boolean {
  const { nextFireAt, nextSlotAt, search } = next;
  const { lastSlotAt } = record;
  if (nextFireAt === undefined) return false;
  if (nextSlotAt === undefined)
    return record.nextFireAt === undefined && search !== undefined && isOtherBuild;
  if (lastSlotAt !== undefined && nextSlotAt <= lastSlotAt) return false;
  if (record.nextFireAt === undefined) return true;
  return record.search === undefined
    ? nextFireAt < record.nextFireAt
    : nextSlotAt < record.search.slotAt;
}

/** Where a schedule whose words did not change goes on: where it was, or earlier when its calendar opens earlier now. */
function placed(record: ScheduleRecord, next: ScheduleDefinition, declarer: Declarer): Placed {
  const { now, build } = declarer;
  const { nextFireAt, nextSlotAt, search, passedSlotAt, passedRest } = record;
  const isOtherBuild = record.build?.buildId !== build?.buildId;
  if (!opensEarlier(record, next, isOtherBuild))
    return { nextFireAt, nextSlotAt, search, passedSlotAt, passedRest };
  // a slot that waits for the calendar comes along: it is looked at no later than the new one
  const isWaiting = passedSlotAt === undefined && search === undefined;
  return { ...nextIn(next), ...passedOf(isWaiting ? openSlotOf(record, now) : passedIn(record)) };
}

/** Where a schedule with other slots goes on; the slots that had come wait for the next evaluation, older ones are dropped. */
function retimed(
  record: ScheduleRecord,
  next: ScheduleDefinition,
  now: Date,
): { readonly at: Placed; readonly dropped: readonly (OpenSlots | undefined)[] } {
  const open = openSlotOf(record, now);
  const passed = passedIn(record);
  const own = { ...nextIn(next), ...sinceNow(next, now) };
  return open === undefined
    ? { at: { ...own, ...passedOf(passed) }, dropped: [] }
    : { at: { ...own, ...passedOf(open) }, dropped: [uncovered(passed, record)] };
}

/** The reservation for the next claimer to settle: nobody waits for the end of a pause any more. */
const unheld = ({ reserved }: ScheduleRecord): ScheduleRecord["reserved"] =>
  reserved === undefined ? undefined : { ...reserved, isHeld: false };

/**
 * A schedule that moves to another tenant, or whose erased tenant was readmitted, begins anew. What stays: the latest slot
 * looked at — a slot never fires a second time for another tenant — and, of a move, the pause and a reservation, which is
 * settled for the tenant it was made for.
 */
function begunAnew(
  stored: ScheduleRow,
  declarer: Declarer,
  definition: ScheduleDefinition,
): DeclaredRow {
  const { record } = stored;
  const fresh = freshRow(declarer, definition, stored.token + 1);
  const { droppedSlotAt } = record;
  const reserved = unheld(record);
  const from = { lastSlotAt: record.lastSlotAt, ...sinceNow(definition, declarer.now) };
  if (record.erasedAt !== undefined)
    return {
      row: { ...fresh, record: { ...fresh.record, ...from, droppedSlotAt, reserved } },
      dropped: [],
    };
  const dropped = leftBehind(record, declarer.now);
  const { isPaused, pauseReason } = record;
  const kept = { isPaused, pauseReason, reserved, ...from };
  return {
    row: {
      ...fresh,
      record: {
        ...{ ...fresh.record, ...ownership(stored, declarer), ...kept },
        droppedSlotAt: latestDropped(record, dropped),
      },
    },
    dropped,
  };
}

/** The row of a schedule that stops: nothing to look at any more but an open reservation. */
function stopped(stored: ScheduleRow, definition: object, declarer: Declarer): DeclaredRow {
  const { record, token } = stored;
  const dropped = leftBehind(record, declarer.now);
  return {
    row: {
      token: token + 1,
      record: {
        ...{ ...record, ...definition, isEnabled: false, ...ownership(stored, declarer) },
        ...{ ...NOWHERE, bufferedSlotAt: undefined, resumed: undefined, reserved: unheld(record) },
        droppedSlotAt: latestDropped(record, dropped),
      },
    },
    dropped,
  };
}

/** The row of an enabled schedule that says something else than before, or the same. */
function redeclared(
  stored: ScheduleRow,
  declarer: Declarer,
  definition: ScheduleDefinition,
): DeclaredRow {
  const { record, token } = stored;
  const { at, dropped: older } =
    isRetimed(record, definition) || !record.isEnabled
      ? retimed(record, definition, declarer.now)
      : { at: placed(record, definition, declarer), dropped: [] };
  // only BufferOne keeps a slot
  const isKept = definition.overlapPolicy === ScheduleOverlapPolicy.BufferOne;
  const { bufferedSlotAt } = record;
  const dropped = droppedOf(record, [...older, isKept ? undefined : bufferedOf(record)]);
  const next: ScheduleRecord = {
    ...{ ...record, ...definition, ...at, ...ownership(stored, declarer) },
    bufferedSlotAt: isKept ? bufferedSlotAt : undefined,
    droppedSlotAt: latestDropped(record, dropped),
  };
  return { row: { record: next, token: token + 1 }, dropped };
}

/** Whether two records say the same: a field that is `undefined` and one that is not there are one. */
const isSameRecord = (a: ScheduleRecord, b: ScheduleRecord): boolean =>
  JSON.stringify(a) === JSON.stringify({ ...a, ...b });

/**
 * The row a build's declaration leaves; `undefined` = as it is, and the evaluation under way goes on: a row that is written
 * ends it, for what it decides is of the row before. An operator's pause, the active execution, the buffered slot
 * and a reservation stay. That the definition's tenant may have schedules at all is the caller's to know.
 */
export function declaredRow(
  declarer: Declarer,
  stored: ScheduleRow | undefined,
  definition: ScheduleDefinition,
): DeclaredRow | undefined {
  if (stored === undefined) return { row: freshRow(declarer, definition, 0), dropped: [] };
  const { record } = stored;
  if (!mayWrite(stored, declarer)) return undefined;
  if (record.erasedAt !== undefined || record.tenantId !== definition.tenantId)
    return begunAnew(stored, declarer, definition);
  if (!definition.isEnabled && record.isEnabled) return stopped(stored, definition, declarer);
  const next = redeclared(stored, declarer, definition);
  return isSameRecord(record, next.row.record) ? undefined : next;
}

/** A reserved fire another build left on the row: only the row's own build may claim it, and that one may be gone. */
export const isLeftOpen = ({ record }: ScheduleRow, { build }: Declarer): boolean =>
  record.reserved !== undefined && !isBuiltBy(record, build);

/** The row of a schedule the build no longer declares; `undefined` = as it is. */
export const removedRow = (stored: ScheduleRow, declarer: Declarer): DeclaredRow | undefined =>
  mayWrite(stored, declarer) && (stored.record.isEnabled || isLeftOpen(stored, declarer))
    ? stopped(stored, {}, declarer)
    : undefined;
