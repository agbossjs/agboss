import type { CalendarProbes } from "./calendar-probes.js";
import type { RawSlots } from "./raw-slots.js";
import { nextDueSlot, type NextDueOptions, type NextSlot } from "./schedule-calendar.js";
import { ScheduleCalendarPolicy } from "./schedule-policies.js";

/**
 * What came due of a schedule by an instant (#1615): the latest slot its calendar lets through, how many raw slots lie
 * behind it, and where the schedule goes on. The span may be an outage of any length: raw slots are counted, never stepped
 * through, and the calendar is asked once when the latest slot is open, and else a number of times that grows with the
 * logarithm of the slots in the closures passed over.
 */

/** How many closures the search for the latest open slot looks behind; past it there is no such slot. */
export const CLOSURES_LOOKED_BEHIND = 20;

export interface DueLook {
  /** The latest slot that is due and open; none when every one was closed. */
  readonly latest?: { readonly slotAt: number; readonly dueAt: number } | undefined;
  /** The raw slots the look is done with, `latest` among them. */
  readonly passed: number;
  /** How many of them the calendar is known to have closed. */
  readonly closed: number;
  /** The last raw slot it is done with; none when the only ones due are deferred past the instant. */
  readonly lastSlotAt?: number | undefined;
  readonly next: NextSlot;
}

/** The raw slots in `[from, upTo]`, `from` being one. */
const countOf = (slots: RawSlots, from: number, upTo: number): number =>
  upTo < from ? 0 : slots.within(from, upTo).count + 1;

/**
 * The first raw slot from `from` on that lies in the closure of `closed`, which opens at `opensAt`: a slot is in it exactly
 * when the calendar gives the same opening for it, so the slots are halved until the closure's first one is found.
 */
async function firstOfClosure(
  slots: RawSlots,
  calendar: CalendarProbes,
  from: number,
  closed: number,
  opensAt: number,
): Promise<number> {
  if (from === closed || (await calendar.nextWorkingAt(from)) === opensAt) return from;
  let before = from;
  let inside = closed;
  for (;;) {
    const middle = before + Math.floor((inside - before) / 2);
    const one = slots.within(before, middle).latest ?? slots.next(before) ?? inside;
    if (one >= inside) return inside;
    if ((await calendar.nextWorkingAt(one)) === opensAt) inside = one;
    else before = one;
  }
}

/** What the search for the latest open slot found on its way back. */
interface Behind extends Pick<DueLook, "latest" | "closed"> {
  /** The first of the slots that are deferred past the instant. */
  readonly pendingFrom?: number | undefined;
  /** The slot a broken calendar answered an earlier instant for: nothing it says is built on. */
  readonly goesBackAt?: number | undefined;
}

/** Whether one more closure is looked behind. The latest slot is asked about whatever the search before it has spent: open, it fires. */
const looksOn = (looks: number, calendar: CalendarProbes): boolean =>
  looks === 0 || (looks < CLOSURES_LOOKED_BEHIND && !calendar.isSpent);

/**
 * The latest open slot in `[from, upTo]`, how many closed ones lie past it, and the first that is deferred past `now`. With
 * its probes spent, or behind the last closure it looks at, there is none: the slots left are too late.
 */
async function latestOpen(
  { slots, policy }: NextDueOptions,
  calendar: CalendarProbes,
  from: number,
  upTo: number,
  now: number,
): Promise<Behind> {
  const defers = policy === ScheduleCalendarPolicy.NextWorkingInstant;
  let slot = upTo;
  let closed = 0;
  let pendingFrom: number | undefined;
  for (let looks = 0; looksOn(looks, calendar); looks += 1) {
    const opensAt = await calendar.nextWorkingAt(slot);
    if (opensAt < slot) return { latest: undefined, closed, goesBackAt: slot };
    if (opensAt === slot || (defers && opensAt <= now))
      return { latest: { slotAt: slot, dueAt: opensAt }, closed, pendingFrom };
    const first = await firstOfClosure(slots, calendar, from, slot, opensAt);
    if (defers) pendingFrom = first;
    else closed += countOf(slots, first, slot);
    if (first === from) break;
    slot = slots.within(from, first - 1).latest ?? from;
  }
  return { latest: undefined, closed, pendingFrom };
}

/** The look at the raw slots from `from` (one of them) up to `now`. */
export async function dueSlotsOf(
  options: NextDueOptions,
  from: number,
  now: number,
): Promise<DueLook> {
  const { slots, calendar } = options;
  const upTo = slots.within(from, now).latest ?? from;
  if (calendar === undefined)
    return {
      latest: { slotAt: upTo, dueAt: upTo },
      passed: countOf(slots, from, upTo),
      closed: 0,
      lastSlotAt: upTo,
      next: await nextDueSlot(options, upTo),
    };
  const behind = await latestOpen(options, calendar, from, upTo, now);
  const { latest, closed, pendingFrom, goesBackAt } = behind;
  // slots deferred past `now` are not due yet: the schedule goes on with them
  const last = pendingFrom === undefined ? upTo : slots.within(from - 1, pendingFrom - 1).latest;
  return {
    latest,
    passed: last === undefined ? 0 : countOf(slots, from, last),
    closed,
    lastSlotAt: last,
    next:
      goesBackAt === undefined
        ? await nextDueSlot(options, last ?? from - 1)
        : { none: "calendar-goes-back", checkedUntil: goesBackAt },
  };
}
