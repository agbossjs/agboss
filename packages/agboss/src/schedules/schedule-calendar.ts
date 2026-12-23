import type { WorkingCalendarHandler } from "../calendar/working-calendar.js";
import { workingMinutes } from "../units/index.js";

/** One working millisecond: the unit has no constructor of its own, a minute over 60,000 is exactly it. */
const ONE_WORKING_MS = workingMinutes(1 / 60_000);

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

/** What a schedule asks a working calendar. */
export interface CalendarProbe {
  /** The first working instant at or after `at`. */
  nextWorkingAt(at: number): Promise<number>;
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
      return end.getTime() - 1;
    },
  };
}

/** The search window of `nextDueSlot` when none is given: a leap year. */
export const DEFAULT_WITHIN = 366 * 86_400_000;

export interface NextDueOptions {
  /** The raw slot strictly after an instant, or `undefined` when there is none. */
  readonly nextRaw: (after: number) => number | undefined;
  readonly calendar?: CalendarProbe;
  readonly policy: ScheduleCalendarPolicy;
  /** How far past `after` a slot may be looked for (epoch ms span); a year when left out. A calendar that never opens ends the search. */
  readonly within?: number;
}

/** What one closed slot leads to: the slot to go on with, and what it cost on the way. */
interface Passed {
  readonly next: number | undefined;
  readonly skipped: number;
  readonly coalesced: number;
  /** Set when the slot is deferred and so is the answer. */
  readonly deferredTo?: number;
}

/** A closed slot under the policy; `working` is the first working instant after it. */
function passClosed(options: NextDueOptions, slot: number, working: number, limit: number): Passed {
  let next = options.nextRaw(slot);
  if (options.policy === ScheduleCalendarPolicy.NextWorkingInstant) {
    if (next === undefined || working < next)
      return { next, skipped: 0, coalesced: 0, deferredTo: working };
    return { next, skipped: 0, coalesced: 1 };
  }
  let skipped = 1;
  while (next !== undefined && next < working && next <= limit) {
    skipped++;
    next = options.nextRaw(next);
  }
  return { next, skipped, coalesced: 0 };
}

/** The first slot after `after` that survives the calendar; `undefined` when none is left within the window. */
export async function nextDueSlot(
  options: NextDueOptions,
  after: number,
): Promise<DueSlot | undefined> {
  const { nextRaw, calendar, within = DEFAULT_WITHIN } = options;
  const limit = after + within;
  let slot = nextRaw(after);
  let skippedNonWorking = 0;
  let coalesced = 0;
  while (slot !== undefined && slot <= limit) {
    const working = calendar === undefined ? slot : await calendar.nextWorkingAt(slot);
    if (working === slot) return { slotAt: slot, dueAt: slot, skippedNonWorking, coalesced };
    const passed = passClosed(options, slot, working, limit);
    if (passed.deferredTo !== undefined)
      return { slotAt: slot, dueAt: passed.deferredTo, skippedNonWorking, coalesced };
    skippedNonWorking += passed.skipped;
    coalesced += passed.coalesced;
    slot = passed.next;
  }
  return undefined;
}
