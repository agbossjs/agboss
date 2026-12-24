import type { ScheduleRecord } from "../infrastructure/schedule.repository.js";
import type { NextDueOptions } from "./schedule-calendar.js";
import { slotsOfSpec } from "./schedule-cadence.js";
import type { RawSlots } from "./raw-slots.js";

/**
 * The slots that had come when a declaration changed a schedule's cadence (#1615): they are of the former cadence, and counted by
 * it. The latest of them that the new cadence has too may still fire; from there on the slots are the new one's.
 */

/** Slots nobody can count: this build cannot read the cadence they are of. */
export interface UncountedSlots {
  readonly from: number;
  readonly until: number;
  readonly cadence: string;
}

export interface FormerSlots {
  /** The one both cadences have; it is not among those `told` counts. */
  readonly kept: number | undefined;
  /** The last of them. */
  readonly last: number;
  /** How many of them, by `upTo`, start nothing because they are no slot of the schedule any more, or are not the latest. */
  told(upTo: number): number;
  readonly uncounted: UncountedSlots | undefined;
  /** What the schedule is looked at with: the kept slot, then the new cadence's. */
  readonly options: NextDueOptions;
}

/** Two cadences without a slot in common within so many steps: none of the slots is taken for one of both. */
const MAX_STEPS = 1_000;

const latestIn = (slots: RawSlots, from: number, upTo: number): number | undefined =>
  slots.within(from - 1, upTo).latest;

/** The latest slot both cadences have between two instants. */
function latestOfBoth(a: RawSlots, b: RawSlots, from: number, until: number): number | undefined {
  let upTo = until;
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const [one, other] = [latestIn(a, from, upTo), latestIn(b, from, upTo)];
    if (one === undefined || other === undefined) return undefined;
    if (one === other) return one;
    upTo = Math.min(one, other);
  }
  return undefined;
}

/** `kept`, then the slots of the new cadence past `floor`. */
const slotsFrom = (slots: RawSlots, kept: number | undefined, floor: number): RawSlots => ({
  next: (after) => (kept !== undefined && after < kept ? kept : slots.next(Math.max(after, floor))),
  within(after, upTo) {
    const isKeptIn = kept !== undefined && after < kept && kept <= upTo;
    const { count, latest } =
      upTo > floor ? slots.within(Math.max(after, floor), upTo) : { count: 0, latest: undefined };
    return { count: count + (isKeptIn ? 1 : 0), latest: latest ?? (isKeptIn ? kept : undefined) };
  },
});

/** The slots a changed definition left on the row; `undefined` = none, or looked at since. */
export function formerSlotsOf(
  record: ScheduleRecord,
  options: NextDueOptions,
): FormerSlots | undefined {
  const { passedRest: rest, nextSlotAt } = record;
  const first = record.passedSlotAt?.getTime();
  if (first === undefined || first <= (record.lastSlotAt?.getTime() ?? Number.NEGATIVE_INFINITY))
    return undefined;
  const until = rest?.until.getTime() ?? first;
  const former = rest === undefined ? undefined : slotsOfSpec(rest.cadence);
  // of slots nobody can count the first alone is known
  const known = former ?? { next: () => undefined, within: withinOne(first) };
  const last = latestIn(known, first, until) ?? first;
  const kept = latestOfBoth(known, options.slots, first, until);
  const floor = Math.max(last, nextSlotAt === undefined ? until : nextSlotAt.getTime() - 1);
  return {
    ...{ kept, last },
    told: (upTo) => {
      const { count } = known.within(first - 1, Math.min(upTo, until));
      return count - (kept !== undefined && kept <= upTo ? 1 : 0);
    },
    uncounted:
      rest === undefined || former !== undefined
        ? undefined
        : { from: first, until, cadence: rest.cadence },
    options: { ...options, slots: slotsFrom(options.slots, kept, floor) },
  };
}

const withinOne =
  (only: number): RawSlots["within"] =>
  (after, upTo) =>
    after < only && only <= upTo ? { count: 1, latest: only } : { count: 0, latest: undefined };
