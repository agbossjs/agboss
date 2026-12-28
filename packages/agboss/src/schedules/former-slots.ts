import type { ScheduleRecord, UncountedSlots } from "../infrastructure/schedule.repository.js";
import { isDueSlot, nextDueSlot, type NextDueOptions } from "./schedule-calendar.js";
import { slotsOfSpec } from "./schedule-cadence.js";
import type { RawSlots } from "./raw-slots.js";

/**
 * The slots that had come when a declaration changed a schedule's cadence (#1615): they are of the former cadence, and counted by
 * it. The latest of them that the new cadence has too may still fire; from there on the slots are the new one's.
 */

export interface FormerSlots {
  /** The one both cadences have; it is not among those `told` counts. */
  readonly kept: number | undefined;
  /** The last of them. */
  readonly last: number;
  /** How many of them, by `upTo`, start nothing because they are no slot of the schedule any more, or are not the latest. */
  readonly told: (upTo: number) => number;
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

/**
 * What the schedule is looked at with when no slot of a former cadence is open: its own slots, which begin at the change of its
 * cadence. A next slot from before that is a former one whose calendar deferred it: it is due still, and none beside it.
 */
export function ownSlotsOf(
  { cadenceSince, nextSlotAt }: ScheduleRecord,
  options: NextDueOptions,
): NextDueOptions {
  if (cadenceSince === undefined) return options;
  const [since, next] = [cadenceSince.getTime(), nextSlotAt?.getTime()];
  const kept = next !== undefined && next <= since ? next : undefined;
  return { ...options, slots: slotsFrom(options.slots, kept, since) };
}

/** The slot a row that is due at `now` names, when no slot of its present cadence was looked at yet. */
function firstNamed(
  { cadenceSince, nextSlotAt, search, nextFireAt, lastSlotAt }: ScheduleRecord,
  now: number,
): { readonly since: number; readonly named: number } | undefined {
  const named = nextSlotAt ?? search?.slotAt;
  if (cadenceSince === undefined || named === undefined || named <= cadenceSince) return undefined;
  const isDue = nextFireAt !== undefined && nextFireAt.getTime() <= now;
  const isLookedAt = lastSlotAt !== undefined && lastSlotAt > cadenceSince;
  return isDue && !isLookedAt
    ? { since: cadenceSince.getTime(), named: named.getTime() }
    : undefined;
}

/**
 * The first slot of the schedule's own when it lies before the one the row names, at a look at `now` that is due: the clock of
 * the instance that declared it was ahead of the store's, and the slot between the two is of no other cadence.
 */
async function firstOwnSlot(
  record: ScheduleRecord,
  options: NextDueOptions,
  now: number,
): Promise<number | undefined> {
  const row = firstNamed(record, now);
  if (row === undefined) return undefined;
  const raw = options.slots.next(row.since);
  if (raw === undefined || raw >= row.named) return undefined;
  // the slots its calendar closed are why it lies further on, as a rule
  const first = await nextDueSlot(options, row.since);
  return isDueSlot(first) && first.slotAt < row.named ? first.slotAt : undefined;
}

/** Where the new cadence begins behind the former slots: at its next slot, or at the change when it names none past it. */
const floorOf = (
  { cadenceSince, nextSlotAt }: ScheduleRecord,
  until: number,
  begins: number | undefined,
): number => {
  const since = cadenceSince?.getTime() ?? until;
  const next = begins ?? nextSlotAt?.getTime();
  return next === undefined || next <= since ? since : next - 1;
};

/** The first slot a changed definition left on the row; none when it was looked at since. */
function firstFormer({ passedSlotAt, lastSlotAt }: ScheduleRecord): number | undefined {
  const isLookedAt =
    passedSlotAt !== undefined && lastSlotAt !== undefined && passedSlotAt <= lastSlotAt;
  return isLookedAt ? undefined : passedSlotAt?.getTime();
}

/**
 * The slots a changed definition left on the row, `first` and those after it. `begins`: the first slot of the new cadence when
 * it is not the row's next (`firstOwnSlot`).
 */
function formerSlotsOf(
  record: ScheduleRecord,
  options: NextDueOptions,
  first: number,
  begins: number | undefined,
): FormerSlots {
  const { passedRest: rest } = record;
  const until = rest?.until.getTime() ?? first;
  const former = formerCadence(first, rest);
  // of slots nobody can count the first alone is known
  const known = former ?? { next: () => undefined, within: withinOne(first) };
  const last = latestIn(known, first, until) ?? first;
  const kept = latestOfBoth(known, options.slots, first, until);
  const floor = Math.max(last, floorOf(record, until, begins));
  return {
    ...{ kept, last },
    told: (upTo) => {
      const { count } = known.within(first - 1, Math.min(upTo, until));
      return count - (kept !== undefined && kept <= upTo ? 1 : 0);
    },
    uncounted: former === undefined ? withoutNumber(first, rest) : undefined,
    options: { ...options, slots: slotsFrom(options.slots, kept, floor) },
  };
}

const withoutNumber = (
  first: number,
  rest: ScheduleRecord["passedRest"],
): UncountedSlots | undefined =>
  rest && { from: new Date(first), until: rest.until, cadence: rest.cadence };

/** The slots a look at a schedule is about. */
export interface SlotsToLookAt {
  /** Those a changed cadence left; none = looked at since, or its cadence never changed. */
  readonly former: FormerSlots | undefined;
  /** The first slot of its own, when the row names a later one. */
  readonly begins: number | undefined;
  readonly options: NextDueOptions;
}

export async function slotsToLookAt(
  record: ScheduleRecord,
  declared: NextDueOptions,
  now: number,
): Promise<SlotsToLookAt> {
  const begins = await firstOwnSlot(record, declared, now);
  const first = firstFormer(record);
  const former = first === undefined ? undefined : formerSlotsOf(record, declared, first, begins);
  return { former, begins, options: former?.options ?? ownSlotsOf(record, declared) };
}

/** The former cadence's slots; from its own beginning on, but for the first when that one is older still. */
function formerCadence(first: number, rest: ScheduleRecord["passedRest"]): RawSlots | undefined {
  const slots = rest === undefined ? undefined : slotsOfSpec(rest.cadence);
  // Stryker disable next-line OptionalChaining: equivalent: rest === undefined implies slots === undefined so short-circuits
  return slots === undefined || rest?.since === undefined
    ? slots
    : slotsFrom(slots, first, rest.since.getTime());
}

const withinOne =
  (only: number): RawSlots["within"] =>
  (after, upTo) =>
    after < only && only <= upTo ? { count: 1, latest: only } : { count: 0, latest: undefined };
