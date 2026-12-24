import type { WorkingCalendarHandler } from "../calendar/working-calendar.js";
import { workingMinutes } from "../units/index.js";
import type { RawSlots } from "./raw-slots.js";
import { DEFAULT_CALENDAR_SEARCH_WINDOW, ScheduleCalendarPolicy } from "./schedule-policies.js";

/** One working millisecond: the unit has no constructor of its own, a minute over 60,000 is exactly it. */
const ONE_WORKING_MS = workingMinutes(1 / 60_000);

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

/** What a schedule asks a working calendar. */
export interface CalendarProbe {
  /** The first working instant at or after `at`. */
  nextWorkingAt(at: number): Promise<number>;
}

/** The instant a calendar's answer names: a project's own code may give anything, and a slot is never placed on a guess. */
function openedAt(end: unknown, at: number): number {
  if (!(end instanceof Date) || Number.isNaN(end.getTime()))
    throw new TypeError("its working calendar answered no valid Date");
  if (end.getTime() <= at)
    throw new RangeError(
      "its working calendar answered an instant that is not after the one asked",
    );
  return end.getTime() - 1;
}

/**
 * The probe of a calendar for a tenant: an instant `t` is working time iff 1 working millisecond after it ends at
 * `t + 1`, so the first working instant at or after `t` is the end of that millisecond, less one.
 */
export function calendarProbeOf(handler: WorkingCalendarHandler, tenantId: string): CalendarProbe {
  return {
    async nextWorkingAt(at) {
      const end = await handler.addWorkingTime({
        from: new Date(at),
        amount: ONE_WORKING_MS,
        tenantId,
      });
      return openedAt(end, at);
    },
  };
}

/** Why no slot is due: the cadence has no raw slot left, or the calendar leaves none open within the window (a dormant schedule). */
export type NoDueSlotReason = "no-raw-slot" | "no-slot-within-window";

/** The answer when no slot is due; `checkedUntil` is where the window ended (the instant to park the schedule at). */
export interface NoDueSlot {
  readonly none: NoDueSlotReason;
  readonly checkedUntil?: number;
}

/** Whether the answer is a slot. */
export const isDueSlot = (answer: DueSlot | NoDueSlot): answer is DueSlot => "slotAt" in answer;

export interface NextDueOptions {
  readonly slots: RawSlots;
  readonly calendar?: CalendarProbe;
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

/** One look at a raw slot: due (now or deferred alone), what its closure passed, or nothing open up to `limit`. */
async function lookAt(
  options: NextDueOptions,
  slot: number,
  limit: number,
): Promise<DueHere | Passed | undefined> {
  const defers = options.policy === ScheduleCalendarPolicy.NextWorkingInstant;
  const working =
    options.calendar === undefined ? slot : await options.calendar.nextWorkingAt(slot);
  if (working === slot) return { dueAt: slot };
  if (working > limit) return undefined;
  const found = passClosed(options, slot, defers ? working : working - 1);
  const isAlone = found.passed === 1 && (found.next === undefined || found.next > working);
  return defers && isAlone ? { dueAt: working } : found;
}

/** The first slot after `after` that survives the calendar; why there is none otherwise. */
export async function nextDueSlot(
  options: NextDueOptions,
  after: number,
): Promise<DueSlot | NoDueSlot> {
  const defers = options.policy === ScheduleCalendarPolicy.NextWorkingInstant;
  let slot = options.slots.next(after);
  if (slot === undefined) return { none: "no-raw-slot" };
  const limit = slot + (options.calendarSearchWindow ?? DEFAULT_CALENDAR_SEARCH_WINDOW);
  let left = 0;
  while (slot !== undefined && slot <= limit) {
    const look = await lookAt(options, slot, limit);
    if (look === undefined) break;
    if ("dueAt" in look)
      return {
        slotAt: slot,
        dueAt: look.dueAt,
        skippedNonWorking: defers ? 0 : left,
        coalesced: defers ? left : 0,
      };
    left += look.passed;
    slot = look.next;
  }
  return { none: "no-slot-within-window", checkedUntil: limit };
}
