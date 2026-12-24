import type { ScheduleRecord } from "../infrastructure/schedule.repository.js";
import { dueSlotsOf, type DueLook } from "./due-slots.js";
import type { RawSlots } from "./raw-slots.js";
import {
  isDueSlot,
  nextDueSlot,
  type NextDueOptions,
  type NextSlot,
  type NoDueSlot,
} from "./schedule-calendar.js";
import { nextOfRow, plannedNextOf, type PlannedNext } from "./schedule-next.js";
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
  /** The schedule was disabled, moved to another tenant or given other slots before it was fired. */
  Dropped = "dropped",
  /** The data of its execution was erased before it began. */
  Erased = "erased",
}

export type SkippedSlots = Partial<Readonly<Record<ScheduleSkipReason, number>>>;

/** The slot to fire. */
export interface PlannedFire {
  readonly slotAt: number;
  readonly isBufferedCatchUp: boolean;
}

export interface SchedulePlan extends PlannedNext {
  readonly fire?: PlannedFire | undefined;
  /** The slot kept until the active execution is over. */
  readonly bufferedSlotAt?: number | undefined;
  /** The slot a changed definition left to be looked at, while a reserved fire is settled before it. */
  readonly passedSlotAt?: number | undefined;
  readonly skipped: SkippedSlots;
  /** The last raw slot the plan is done with; none = nothing new came due. */
  readonly lastSlotAt?: number | undefined;
  /** Set when no slot is to come: the calendar closes a whole window or goes back, or the cadence has none left. */
  readonly dormant?: NoDueSlot | undefined;
}

export interface SchedulePlanInput {
  readonly record: ScheduleRecord;
  readonly meta: Pick<ScheduleMeta, "misfirePolicy" | "misfireGrace" | "overlapPolicy">;
  readonly options: NextDueOptions;
  readonly now: number;
  /** Whether the last execution it started is not over; asked only when the policy depends on it. */
  readonly isActive: boolean;
}

export const added = (
  skipped: SkippedSlots,
  reason: ScheduleSkipReason,
  count: number,
): SkippedSlots =>
  count <= 0 ? skipped : { ...skipped, [reason]: (skipped[reason] ?? 0) + count };

/** Whether an instant is one of the raw slots. */
export const isSlotOf = (slots: RawSlots, at: number): boolean =>
  slots.within(at - 1, at).latest === at;

/** What came due by an instant, and what is left after the slots a lifted pause passes over. */
interface Come {
  readonly at: PlannedNext;
  readonly look?: DueLook | undefined;
  /** What the look found to come; none = the row's own stands. */
  readonly next?: NextSlot | undefined;
  readonly lastSlotAt?: number | undefined;
  readonly skipped: SkippedSlots;
}

/**
 * Where the search for a slot goes on when the row names none that is still to be looked at: a parked schedule that was woken
 * begins at that instant, and what lies between is told as closed, for its calendar closed it.
 */
function searchedFrom(slots: RawSlots, { at, lastSlotAt }: Come) {
  const before = (at.nextFireAt ?? 0) - 1;
  if (at.search !== undefined) return { from: at.search, closed: 0 };
  if (lastSlotAt === undefined || lastSlotAt >= before)
    return { from: lastSlotAt ?? before, closed: 0 };
  return { from: before, closed: slots.within(lastSlotAt, before).count };
}

/** The look at everything due by `now`, from the schedule's own next slot on. */
async function comeBy(options: NextDueOptions, from: Come, now: number): Promise<Come> {
  const { at, lastSlotAt } = from;
  if (at.nextFireAt === undefined || at.nextFireAt > now) return from;
  const { nextSlotAt } = at;
  if (nextSlotAt !== undefined && (lastSlotAt === undefined || nextSlotAt > lastSlotAt))
    return lookOf(options, nextSlotAt, now, from);
  const search = searchedFrom(options.slots, from);
  const next = await nextDueSlot(options, search.from);
  const skipped = added(from.skipped, ScheduleSkipReason.NonWorking, search.closed);
  if (!isDueSlot(next) || next.dueAt > now)
    return { ...from, next, at: plannedNextOf(next, now), skipped };
  return lookOf(options, next.slotAt, now, {
    ...from,
    skipped: added(skipped, ScheduleSkipReason.NonWorking, next.skippedNonWorking),
  });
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
    at: plannedNextOf(look.next, now),
    lastSlotAt: look.lastSlotAt ?? lastSlotAt,
    skipped: added(skipped, ScheduleSkipReason.NonWorking, look.closed),
  };
}

/**
 * Where the row stands. A slot that had come when a declaration changed the slots is looked at first: with the usual rules when
 * the new definition has it too, else it is told, and the schedule goes on with the declaration's next.
 */
function standing({ record, options }: SchedulePlanInput): Come {
  const lastSlotAt = record.lastSlotAt?.getTime();
  const passed = record.passedSlotAt?.getTime();
  const row: Come = { at: nextOfRow(record), lastSlotAt, skipped: {} };
  if (passed === undefined || (lastSlotAt !== undefined && passed <= lastSlotAt)) return row;
  if (isSlotOf(options.slots, passed))
    return { ...row, at: { nextFireAt: passed, nextSlotAt: passed } };
  const { resumed } = record;
  const isPassedOver = resumed?.catchesUp === false && passed <= resumed.at.getTime();
  const reason = isPassedOver ? ScheduleSkipReason.Paused : ScheduleSkipReason.Misfire;
  return { ...row, lastSlotAt: passed, skipped: { [reason]: 1 } };
}

/** What is told of the way to the next slot: the closed ones, or that there is none. */
const aheadOf = (
  skipped: SkippedSlots,
  next: NextSlot | undefined,
): Pick<SchedulePlan, "skipped" | "dormant"> => {
  if (next === undefined) return { skipped };
  if ("none" in next) return { skipped, dormant: next };
  return { skipped: added(skipped, ScheduleSkipReason.NonWorking, next.skippedNonWorking) };
};

/** The slots a pause that was lifted without a catch-up passes over: all that came due by then, a buffered one too. */
async function pastPause(input: SchedulePlanInput): Promise<Come> {
  const { resumed, bufferedSlotAt } = input.record;
  const start = standing(input);
  if (resumed === undefined || resumed.catchesUp) return start;
  const { look, next, ...come } = await comeBy(input.options, start, resumed.at.getTime());
  const missed =
    (look === undefined ? 0 : look.passed - look.closed) + (bufferedSlotAt === undefined ? 0 : 1);
  const { skipped, dormant } = aheadOf(come.skipped, next);
  return { ...come, next: dormant, skipped: added(skipped, ScheduleSkipReason.Paused, missed) };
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
  const { record, now, options } = input;
  const come = await comeBy(options, await pastPause(input), now);
  const { due, missed } = latestOf(input, come.look);
  const isKept = record.resumed === undefined || record.resumed.catchesUp;
  const { dropped, ...choice } = chosen(
    input,
    due,
    isKept ? record.bufferedSlotAt?.getTime() : undefined,
  );
  const told = added(
    added(come.skipped, ScheduleSkipReason.Misfire, missed),
    ScheduleSkipReason.Overlap,
    dropped,
  );
  return { ...choice, ...come.at, lastSlotAt: come.lastSlotAt, ...aheadOf(told, come.next) };
}

/** The slot when it is newer than the reserved one. */
const newerThan = (slotAt: number, at: Date | undefined): number | undefined =>
  at !== undefined && at.getTime() > slotAt ? at.getTime() : undefined;

/**
 * What comes of a schedule once its reserved slot is settled: its own next slot, or the first past the settled one. Without
 * `options` — the schedule is stopped, or not this build's to plan — the row's own stands.
 */
export async function planPastReserved(
  record: ScheduleRecord,
  options: NextDueOptions | undefined,
  slotAt: number,
  now: number,
): Promise<SchedulePlan> {
  const own = nextOfRow(record);
  const kept = {
    lastSlotAt: Math.max(slotAt, record.lastSlotAt?.getTime() ?? slotAt),
    bufferedSlotAt: newerThan(slotAt, record.bufferedSlotAt),
    passedSlotAt: newerThan(slotAt, record.passedSlotAt),
  };
  const { nextSlotAt } = own;
  // a buffered slot fires after the schedule has gone on: what is due next stands
  if (options === undefined || nextSlotAt === undefined || nextSlotAt > slotAt)
    return { ...own, ...kept, skipped: {} };
  const next = await nextDueSlot(options, slotAt);
  const between = options.slots.within(nextSlotAt - 1, slotAt - 1).count;
  const told = added({}, ScheduleSkipReason.Misfire, between);
  return { ...plannedNextOf(next, now), ...kept, ...aheadOf(told, next) };
}
