import type { ScheduleRecord } from "../infrastructure/schedule.repository.js";
import { dueSlotsOf, nextFireAtOf, rawSlotOf, type DueLook } from "./due-slots.js";
import {
  isDueSlot,
  nextDueSlot,
  type DueSlot,
  type NextDueOptions,
  type NoDueSlot,
} from "./schedule-calendar.js";
import { ScheduleMisfirePolicy, ScheduleOverlapPolicy } from "./schedule-policies.js";
import type { ScheduleMeta } from "./schedule.decorator.js";

/**
 * What one look decides for a schedule (#1615), from its row, its declaration and the instant alone: which slot fires, which
 * one is kept, which ones are dropped and why, and when it is looked at again. It writes nothing and starts nothing.
 */

/** Why a slot started nothing. */
export enum ScheduleSkipReason {
  /** Its time passed while no worker fired it, and it was older than the policy allows. */
  Misfire = "misfire",
  /** The previous execution was not over. */
  Overlap = "overlap",
  /** Its working calendar closed it. */
  NonWorking = "non-working",
  /** It came due during an operator's pause. */
  Paused = "paused",
}

export type SkippedSlots = Partial<Readonly<Record<ScheduleSkipReason, number>>>;

/** The slot to fire. */
export interface PlannedFire {
  readonly slotAt: number;
  readonly isBufferedCatchUp: boolean;
}

export interface SchedulePlan {
  readonly fire?: PlannedFire | undefined;
  /** The slot kept until the active execution is over. */
  readonly bufferedSlotAt?: number | undefined;
  readonly skipped: SkippedSlots;
  /** The last raw slot the plan is done with; none = nothing new came due. */
  readonly lastSlotAt?: number | undefined;
  readonly nextFireAt: number | undefined;
  /** Set when no slot is to come: the calendar closes a whole window, or the cadence has none left. */
  readonly dormant?: NoDueSlot | undefined;
}

export interface SchedulePlanInput {
  readonly record: ScheduleRecord;
  readonly meta: Pick<
    ScheduleMeta,
    "misfirePolicy" | "misfireGrace" | "overlapPolicy" | "calendarSearchWindow"
  >;
  readonly options: NextDueOptions;
  readonly now: number;
  /** Whether the last execution it started is not over; asked only when the policy depends on it. */
  readonly isActive: boolean;
}

const added = (skipped: SkippedSlots, reason: ScheduleSkipReason, count: number): SkippedSlots =>
  count <= 0 ? skipped : { ...skipped, [reason]: (skipped[reason] ?? 0) + count };

/** What came due by an instant, and what is left after the slots a lifted pause passes over. */
interface Come {
  readonly look?: DueLook | undefined;
  readonly nextFireAt: number | undefined;
  readonly next?: DueSlot | NoDueSlot | undefined;
  readonly lastSlotAt?: number | undefined;
  readonly skipped: SkippedSlots;
}

/** The look at everything due by `now`, from the schedule's own next slot on. */
async function comeBy(
  { options, meta }: SchedulePlanInput,
  from: Come,
  now: number,
): Promise<Come> {
  const { nextFireAt, lastSlotAt } = from;
  if (nextFireAt === undefined || nextFireAt > now) return from;
  const stood = rawSlotOf(options.slots, nextFireAt, meta.calendarSearchWindow);
  if (stood !== undefined && (lastSlotAt === undefined || stood > lastSlotAt))
    return lookOf(options, stood, now, from);
  // the end of a window that held no open slot is no slot itself: the search goes on from there
  const next = await nextDueSlot(options, nextFireAt - 1);
  return isDueSlot(next) && next.dueAt <= now
    ? lookOf(options, next.slotAt, now, from)
    : { ...from, next, nextFireAt: nextFireAtOf(next) };
}

async function lookOf(
  options: NextDueOptions,
  stood: number,
  now: number,
  { skipped, lastSlotAt }: Come,
): Promise<Come> {
  const look = await dueSlotsOf(options, stood, now);
  return {
    look,
    next: look.next,
    nextFireAt: nextFireAtOf(look.next),
    lastSlotAt: look.lastSlotAt ?? lastSlotAt,
    skipped: added(skipped, ScheduleSkipReason.NonWorking, look.closed),
  };
}

/** The slots the calendar closed on the way to the next one. */
const aheadOf = (next: DueSlot | NoDueSlot | undefined): number =>
  next !== undefined && isDueSlot(next) ? next.skippedNonWorking : 0;

/** The slots a pause that was lifted without a catch-up passes over: all that came due by then, a buffered one too. */
async function pastPause(input: SchedulePlanInput): Promise<Come> {
  const { nextFireAt, lastSlotAt, resumed, bufferedSlotAt } = input.record;
  const start: Come = {
    nextFireAt: nextFireAt?.getTime(),
    lastSlotAt: lastSlotAt?.getTime(),
    skipped: {},
  };
  if (resumed === undefined || resumed.catchesUp) return start;
  const { look, ...come } = await comeBy(input, start, resumed.at.getTime());
  const ahead = aheadOf(come.next);
  const missed =
    (look === undefined ? 0 : look.passed - look.closed) + (bufferedSlotAt === undefined ? 0 : 1);
  const skipped = added(come.skipped, ScheduleSkipReason.NonWorking, ahead);
  return { ...come, next: undefined, skipped: added(skipped, ScheduleSkipReason.Paused, missed) };
}

/** Whether the latest due slot may still fire at `now`. */
export const isInTime = (
  { record, meta, now }: Pick<SchedulePlanInput, "record" | "meta" | "now">,
  dueAt: number,
): boolean =>
  meta.misfirePolicy === ScheduleMisfirePolicy.CatchUpOne ||
  record.resumed?.catchesUp === true ||
  now - dueAt <= meta.misfireGrace;

/** The slot that fires or is kept, given the one that came due and the one that was kept. */
function chosen(
  input: SchedulePlanInput,
  due: number | undefined,
  kept: number | undefined,
): Pick<SchedulePlan, "fire" | "bufferedSlotAt"> & { readonly dropped: number } {
  const { overlapPolicy } = input.meta;
  const isBlocked = input.isActive && overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
  const latest = due ?? kept;
  if (latest === undefined) return { dropped: 0 };
  const isBothThere = due !== undefined && kept !== undefined;
  if (!isBlocked)
    return {
      fire: { slotAt: latest, isBufferedCatchUp: due === undefined },
      dropped: isBothThere ? 1 : 0,
    };
  return overlapPolicy === ScheduleOverlapPolicy.BufferOne
    ? { bufferedSlotAt: latest, dropped: isBothThere ? 1 : 0 }
    : { dropped: isBothThere ? 2 : 1 };
}

/** The latest slot that came due, while it may still fire, and how many are too late. */
function latestOf(
  input: SchedulePlanInput,
  look: DueLook | undefined,
): { readonly due: number | undefined; readonly missed: number } {
  if (look === undefined) return { due: undefined, missed: 0 };
  const { latest, passed, closed } = look;
  const due = latest !== undefined && isInTime(input, latest.dueAt) ? latest.slotAt : undefined;
  return { due, missed: passed - closed - (due === undefined ? 0 : 1) };
}

/** The plan of a schedule without a reserved fire at `now`. */
export async function schedulePlanOf(input: SchedulePlanInput): Promise<SchedulePlan> {
  const { record, now } = input;
  const past = await pastPause(input);
  const come = await comeBy(input, past, now);
  const { next } = come;
  const { due, missed } = latestOf(input, come.look);
  const isKept = record.resumed === undefined || record.resumed.catchesUp;
  const { dropped, ...choice } = chosen(
    input,
    due,
    isKept ? record.bufferedSlotAt?.getTime() : undefined,
  );
  const skipped = [
    [ScheduleSkipReason.Misfire, missed],
    [ScheduleSkipReason.Overlap, dropped],
    [ScheduleSkipReason.NonWorking, aheadOf(next)],
  ] as const;
  return {
    ...choice,
    skipped: skipped.reduce((sum, [reason, count]) => added(sum, reason, count), come.skipped),
    lastSlotAt: come.lastSlotAt,
    nextFireAt: come.nextFireAt,
    ...(next === undefined || isDueSlot(next) ? {} : { dormant: next }),
  };
}

/** The last slot looked at once the reserved one is settled, and the kept slot that is newer than it. */
const keptPast = (
  { lastSlotAt, bufferedSlotAt }: ScheduleRecord,
  slotAt: number,
): Pick<SchedulePlan, "lastSlotAt" | "bufferedSlotAt"> => ({
  lastSlotAt: Math.max(slotAt, lastSlotAt?.getTime() ?? slotAt),
  bufferedSlotAt: [bufferedSlotAt?.getTime()].find((at) => at !== undefined && at > slotAt),
});

/** What came of a schedule once its reserved slot is settled: its own next slot, or the first past the settled one. */
export async function planPastReserved(
  { record, options, meta }: Pick<SchedulePlanInput, "record" | "options" | "meta">,
  slotAt: number,
): Promise<SchedulePlan> {
  const nextFireAt = record.nextFireAt?.getTime();
  const kept = keptPast(record, slotAt);
  const stood =
    nextFireAt === undefined
      ? undefined
      : rawSlotOf(options.slots, nextFireAt, meta.calendarSearchWindow);
  // a buffered slot fires after the schedule has gone on: what is due next stands
  if (nextFireAt === undefined || stood === undefined || stood > slotAt)
    return { nextFireAt, ...kept, skipped: {} };
  const next = await nextDueSlot(options, slotAt);
  const between = options.slots.within(stood - 1, slotAt - 1).count;
  return {
    nextFireAt: nextFireAtOf(next),
    ...kept,
    skipped: added({}, ScheduleSkipReason.Misfire, between),
    ...(isDueSlot(next) ? {} : { dormant: next }),
  };
}
