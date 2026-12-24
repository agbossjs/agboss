import type { CalendarProbes } from "./calendar-probes.js";
import type { RawSlots } from "./raw-slots.js";

/** What a schedule does with a slot that falls outside working time (#1615). */
export enum ScheduleCalendarPolicy {
  /** The slot is dropped. */
  Skip = "skip",
  /** The slot waits for the next working instant, unless the next slot comes first or together. */
  NextWorkingInstant = "next-working-instant",
}

/** One due slot: its identity (the raw slot, what the fence keys on), when it runs, and what was passed over. */
export interface DueSlot {
  /** The raw slot instant (epoch ms): the fence key of the slot. */
  readonly slotAt: number;
  /** When it runs: `slotAt`, or the next working instant it was deferred to. */
  readonly dueAt: number;
  /** Slots dropped as non-working on the way (`Skip`). */
  readonly skippedNonWorking: number;
  /** Slots folded into a later one because the deferral reached it (`NextWorkingInstant`). */
  readonly coalesced: number;
}

/** The search window of `nextDueSlot` when a schedule gives no `calendarSearchWindow`: a leap year, so that a yearly slot has its next one in it. */
export const DEFAULT_CALENDAR_SEARCH_WINDOW = 366 * 86_400_000;

/**
 * Why no slot is due: the cadence has no raw slot left, the calendar leaves none open within the window, or it answers an
 * instant before the one it is asked about, which no search can go on from. The last two leave the schedule dormant.
 */
export type NoDueSlotReason = "no-raw-slot" | "no-slot-within-window" | "calendar-goes-back";

/** The answer when no slot is due; `checkedUntil` is where the window ends, or the slot a broken calendar was asked about. */
export interface NoDueSlot {
  readonly none: NoDueSlotReason;
  readonly checkedUntil?: number;
}

/** Where a search stands: the raw slot it asks about next, and the end of its window. */
export interface CalendarSearch {
  readonly slotAt: number;
  readonly until: number;
}

/** The answer when the probes of one evaluation are spent: the search goes on from `search` at the next one. */
export interface UnfinishedSearch extends Pick<DueSlot, "skippedNonWorking" | "coalesced"> {
  readonly search: CalendarSearch;
}

/** What a search for the next slot ends with. */
export type NextSlot = DueSlot | NoDueSlot | UnfinishedSearch;

/** Whether the answer is a slot. */
export const isDueSlot = (answer: NextSlot): answer is DueSlot => "slotAt" in answer;

/** Whether the search goes on at the next evaluation. */
export const isUnfinished = (answer: NextSlot): answer is UnfinishedSearch => "search" in answer;

export interface NextDueOptions {
  readonly slots: RawSlots;
  /** The calendar with the probes this evaluation has left. */
  readonly calendar?: CalendarProbes;
  readonly policy: ScheduleCalendarPolicy;
  /**
   * How far past the first raw slot a working one is looked for (epoch ms span; `DEFAULT_CALENDAR_SEARCH_WINDOW` when left
   * out). Anchored at the first raw slot, never at `after`, so a cron of rare dates is not dormant for being far off.
   */
  readonly calendarSearchWindow?: number;
}

/** What one closed slot leads to: the slot to go on with, and how many slots it left behind, itself included. */
interface Passed {
  readonly next: number | undefined;
  readonly passed: number;
}

/**
 * The slots a closure swallows, from the closed `slot` to `until`, the last instant of it that matters; one question to
 * the calendar covers them all. `Skip` goes on from the first slot past the closure. `NextWorkingInstant` goes on from
 * the last slot the closure or its end holds: that one fires, or is deferred alone.
 */
function passClosed(options: NextDueOptions, slot: number, until: number): Passed {
  const { count, latest } = options.slots.within(slot, until);
  if (options.policy === ScheduleCalendarPolicy.NextWorkingInstant && latest !== undefined)
    return { next: latest, passed: count };
  return { next: options.slots.next(latest ?? slot), passed: count + 1 };
}

/** Where a raw slot is due, when it is the one to fire. */
interface DueHere {
  readonly dueAt: number;
}

/** One look at a raw slot: due (now or deferred alone), what its closure passed, or that the search is over. */
async function lookAt(
  options: NextDueOptions,
  { slotAt: slot, until }: CalendarSearch,
): Promise<DueHere | Passed | NoDueSlot> {
  const defers = options.policy === ScheduleCalendarPolicy.NextWorkingInstant;
  const working =
    options.calendar === undefined ? slot : await options.calendar.nextWorkingAt(slot);
  if (working === slot) return { dueAt: slot };
  if (working < slot) return { none: "calendar-goes-back", checkedUntil: slot };
  if (working > until) return { none: "no-slot-within-window", checkedUntil: until };
  const found = passClosed(options, slot, defers ? working : working - 1);
  const isAlone = found.passed === 1 && (found.next === undefined || found.next > working);
  return defers && isAlone ? { dueAt: working } : found;
}

/** The search from the first raw slot after `after`; none when the cadence has no slot left. */
function searchFrom(options: NextDueOptions, after: number): CalendarSearch | undefined {
  const slotAt = options.slots.next(after);
  const window = options.calendarSearchWindow ?? DEFAULT_CALENDAR_SEARCH_WINDOW;
  return slotAt === undefined ? undefined : { slotAt, until: slotAt + window };
}

/** The slots a search left behind: dropped, or folded into the one that fires. */
const leftBy = (
  { policy }: NextDueOptions,
  left: number,
): Pick<DueSlot, "skippedNonWorking" | "coalesced"> =>
  policy === ScheduleCalendarPolicy.NextWorkingInstant
    ? { skippedNonWorking: 0, coalesced: left }
    : { skippedNonWorking: left, coalesced: 0 };

/** The first slot after an instant, or from where an unfinished search stands, that survives the calendar; why there is none otherwise. */
export async function nextDueSlot(
  options: NextDueOptions,
  from: number | CalendarSearch,
): Promise<NextSlot> {
  const search = typeof from === "number" ? searchFrom(options, from) : from;
  if (search === undefined) return { none: "no-raw-slot" };
  const { until } = search;
  let slotAt: number | undefined = search.slotAt;
  let left = 0;
  while (slotAt !== undefined && slotAt <= until) {
    const passed = leftBy(options, left);
    if (options.calendar?.isSpent === true) return { search: { slotAt, until }, ...passed };
    const look = await lookAt(options, { slotAt, until });
    if ("none" in look) return look;
    if ("dueAt" in look) return { slotAt, dueAt: look.dueAt, ...passed };
    left += look.passed;
    slotAt = look.next;
  }
  return { none: "no-slot-within-window", checkedUntil: until };
}
