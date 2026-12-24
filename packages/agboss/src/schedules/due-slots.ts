import type { RawSlots } from "./raw-slots.js";
import {
  isDueSlot,
  nextDueSlot,
  type DueSlot,
  type NextDueOptions,
  type NoDueSlot,
} from "./schedule-calendar.js";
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
  readonly next: DueSlot | NoDueSlot;
}

type Probe = NonNullable<NextDueOptions["calendar"]>;

/** The raw slots in `[from, upTo]`, `from` being one. */
const countOf = (slots: RawSlots, from: number, upTo: number): number =>
  upTo < from ? 0 : slots.within(from, upTo).count + 1;

/**
 * The first raw slot from `from` on that lies in the closure of `closed`, which opens at `opensAt`: a slot is in it exactly
 * when the calendar gives the same opening for it, so the slots are halved until the closure's first one is found.
 */
async function firstOfClosure(
  slots: RawSlots,
  calendar: Probe,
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

/** The latest open slot in `[from, upTo]`, how many closed ones lie past it, and the first that is deferred past `now`. */
async function latestOpen(
  { slots, policy }: NextDueOptions,
  calendar: Probe,
  from: number,
  upTo: number,
  now: number,
): Promise<Pick<DueLook, "latest" | "closed"> & { readonly pendingFrom?: number }> {
  const defers = policy === ScheduleCalendarPolicy.NextWorkingInstant;
  let slot = upTo;
  let closed = 0;
  let pendingFrom: number | undefined;
  for (let looks = 0; looks < CLOSURES_LOOKED_BEHIND; looks += 1) {
    const opensAt = await calendar.nextWorkingAt(slot);
    if (opensAt === slot || (defers && opensAt <= now))
      return { latest: { slotAt: slot, dueAt: opensAt }, closed, ...pending(pendingFrom) };
    const first = await firstOfClosure(slots, calendar, from, slot, opensAt);
    if (defers) pendingFrom = first;
    else closed += countOf(slots, first, slot);
    if (first === from) break;
    slot = slots.within(from, first - 1).latest ?? from;
  }
  return { closed, ...pending(pendingFrom) };
}

const pending = (pendingFrom: number | undefined): { readonly pendingFrom?: number } =>
  pendingFrom === undefined ? {} : { pendingFrom };

/** The raw slot a schedule due at `dueAt` stands at: the latest one by then, for a deferred slot runs after its own instant. */
export const rawSlotOf = (slots: RawSlots, dueAt: number, window: number): number | undefined =>
  slots.within(dueAt - 1, dueAt).latest ?? slots.within(dueAt - window - 1, dueAt).latest;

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
  const { latest, closed, pendingFrom } = await latestOpen(options, calendar, from, upTo, now);
  // slots deferred past `now` are not due yet: the schedule goes on with them
  const last = pendingFrom === undefined ? upTo : slots.within(from - 1, pendingFrom - 1).latest;
  return {
    latest,
    passed: last === undefined ? 0 : countOf(slots, from, last),
    closed,
    lastSlotAt: last,
    next: await nextDueSlot(options, last ?? from - 1),
  };
}

/** When a schedule is looked at next: its next slot's time, or the end of the window its calendar closed. */
export const nextFireAtOf = (next: DueSlot | NoDueSlot): number | undefined =>
  isDueSlot(next) ? next.dueAt : next.checkedUntil;
