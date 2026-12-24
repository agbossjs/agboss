/**
 * #1615 AC3-AC5: the plan against an oracle that steps through the slots one by one and asks the calendar about each, where the
 * plan counts spans and halves closures. Both are led through one random life — looks at random intervals, outages,
 * executions that last — and must agree on every slot that fires, is kept or is dropped. The test's name has the seed.
 */
import { describe, expect, it } from "vitest";
import type { ScheduleRecord } from "../../src/infrastructure/schedule.repository.js";
import { CalendarProbes } from "../../src/schedules/calendar-probes.js";
import type { RawSlots } from "../../src/schedules/raw-slots.js";
import {
  isDueSlot,
  nextDueSlot,
  type NextDueOptions,
} from "../../src/schedules/schedule-calendar.js";
import {
  schedulePlanOf,
  ScheduleSkipReason,
  type SchedulePlan,
} from "../../src/schedules/schedule-plan.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import { plannedNextOf, storedNext } from "../../src/schedules/schedule-next.js";
import { ms } from "../../src/units/index.js";
import { drawsOf, type Draws } from "../app/support/root-queue-search-stores.js";
import { recordOf } from "./support/plan-data.js";

/** The slots and the calendar of one life, small enough to be stepped through. */
interface World {
  readonly raw: readonly number[];
  /** `[from, to)` spans of working time; none = every instant works. */
  readonly open: readonly (readonly [number, number])[] | undefined;
  readonly policy: ScheduleCalendarPolicy;
  readonly overlapPolicy: ScheduleOverlapPolicy;
  readonly misfirePolicy: ScheduleMisfirePolicy;
  readonly grace: number;
}

/** The life's looks end at `LIFE`; one slot far past it keeps the cadence alive. */
const LIFE = 1_000;
const FAR = 100_000;
const WINDOW = ms(FAR * 10);

const opensAt = ({ open }: World, time: number): number => {
  const span = open?.find(([, to]) => time < to);
  return span === undefined ? time : Math.max(time, span[0]);
};

const listed = (raw: readonly number[]): RawSlots => ({
  next: (after) => raw.find((slot) => slot > after),
  within(after, upTo) {
    const inside = raw.filter((slot) => slot > after && slot <= upTo);
    return { count: inside.length, latest: inside.at(-1) };
  },
});

const oneOf = <T>(draws: Draws, values: readonly T[]): T => values[draws.pick(values.length)] as T;

function worldOf(draws: Draws): World {
  const raw: number[] = [];
  for (let slot = draws.pick(30) + 1; slot < LIFE; slot += 1 + draws.pick(30)) raw.push(slot);
  const open: (readonly [number, number])[] = [];
  for (let from = draws.pick(80); from < LIFE + 200;) {
    const to = from + 1 + draws.pick(120);
    open.push([from, to]);
    from = to + 60 + draws.pick(120);
  }
  return {
    raw: [...raw, FAR],
    open: oneOf(draws, [undefined, [...open, [FAR, FAR * 2]], [...open, [FAR, FAR * 2]]]),
    policy: oneOf(draws, Object.values(ScheduleCalendarPolicy)),
    overlapPolicy: oneOf(draws, Object.values(ScheduleOverlapPolicy)),
    misfirePolicy: oneOf(draws, Object.values(ScheduleMisfirePolicy)),
    grace: oneOf(draws, [0, 5, 40]),
  };
}

/** Every slot that can fire, with when: the closed ones dropped, or deferred and folded into the latest due with them. */
function firable(world: World): readonly { readonly slotAt: number; readonly dueAt: number }[] {
  const due = world.raw.map((slotAt) => ({ slotAt, dueAt: opensAt(world, slotAt) }));
  return world.policy === ScheduleCalendarPolicy.Skip
    ? due.filter(({ slotAt, dueAt }) => slotAt === dueAt)
    : due.filter(({ dueAt }, index) => due[index + 1]?.dueAt !== dueAt);
}

/** The oracle: what a look does, one slot at a time. */
class Stepped {
  #handled = 0;
  #kept: number | undefined;

  constructor(private readonly world: World) {}

  look(now: number, isActive: boolean) {
    const { overlapPolicy, misfirePolicy, grace } = this.world;
    const slots = firable(this.world);
    const come = slots.slice(this.#handled).filter(({ dueAt }) => dueAt <= now);
    this.#handled += come.length;
    const latest = come.at(-1);
    const isInTime =
      latest !== undefined &&
      (misfirePolicy === ScheduleMisfirePolicy.CatchUpOne || now - latest.dueAt <= grace);
    const candidate = isInTime ? latest.slotAt : this.#kept;
    const isBlocked = isActive && overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
    this.#kept =
      isBlocked && overlapPolicy === ScheduleOverlapPolicy.BufferOne ? candidate : undefined;
    const fire = isBlocked ? undefined : candidate;
    return { fire, kept: this.#kept, next: slots[this.#handled]?.dueAt };
  }
}

const dateOf = (time: number | undefined): Date | undefined =>
  time === undefined ? undefined : new Date(time);

const toldIn = ({ skipped }: SchedulePlan): number =>
  Object.values(ScheduleSkipReason).reduce((sum, reason) => sum + (skipped[reason] ?? 0), 0);

/** The options of one look: its probes are its own, `max` of them. */
const optionsOf = (world: World, max: number): NextDueOptions => ({
  ...{ slots: listed(world.raw), policy: world.policy, calendarSearchWindow: WINDOW },
  ...(world.open === undefined
    ? {}
    : {
        calendar: new CalendarProbes(
          { nextWorkingAt: (time) => Promise.resolve(opensAt(world, time)) },
          max,
        ),
      }),
});

const MANY = 10_000;

describe("#1615: the plan against slots stepped through one by one", () => {
  it.each(Array.from({ length: 400 }, (_, seed) => seed))("seed %i", async (seed) => {
    const draws = drawsOf(seed);
    const world = worldOf(draws);
    const meta = {
      ...{ overlapPolicy: world.overlapPolicy, misfirePolicy: world.misfirePolicy },
      misfireGrace: ms(world.grace),
    };
    const isFolded =
      world.open !== undefined && world.policy === ScheduleCalendarPolicy.NextWorkingInstant;
    const oracle = new Stepped(world);
    const first = await nextDueSlot(optionsOf(world, MANY), 0);
    let record: ScheduleRecord = recordOf(storedNext(plannedNextOf(first, 0)));
    let told = isDueSlot(first) ? first.skippedNonWorking : 0;
    let fires = 0;
    for (let now = 0; now < LIFE; now += 1 + draws.pick(draws.chance(0.1) ? 500 : 25)) {
      const isActive = draws.chance(0.4);
      const expected = oracle.look(now, isActive);

      const plan = await schedulePlanOf({
        ...{ record, meta, now, isActive },
        options: optionsOf(world, MANY),
      });

      const { fire, bufferedSlotAt: kept, nextFireAt: next } = plan;
      expect({ fire: fire?.slotAt, kept, next }, `at ${String(now)}`).toEqual(expected);
      fires += fire === undefined ? 0 : 1;
      told += toldIn(plan);
      // no slot vanishes: every one before the next is fired, kept or told as dropped (a folded one runs as the later one)
      const gone = world.raw.filter((slot) => slot < (next ?? FAR)).length;
      if (!isFolded)
        expect(fires + told + (kept === undefined ? 0 : 1), `told at ${String(now)}`).toBe(gone);
      record = recordOf({
        ...storedNext(plan),
        ...{ lastSlotAt: dateOf(plan.lastSlotAt), bufferedSlotAt: dateOf(kept) },
      });
    }
  });
});

describe("#1615: a search cut into evaluations of few probes", () => {
  it.each(Array.from({ length: 200 }, (_, seed) => seed))(
    "seed %i: it goes on where it stood, tells each closed slot once and finds the slot one long search finds",
    async (seed) => {
      const draws = drawsOf(seed);
      const world = worldOf(draws);
      const max = 1 + draws.pick(3);
      const whole = await nextDueSlot(optionsOf(world, MANY), 0);
      let next = await nextDueSlot(optionsOf(world, max), 0);
      let closed = 0;
      for (let looks = 0; "search" in next; looks += 1) {
        expect(looks).toBeLessThan(world.raw.length);
        closed += next.skippedNonWorking;
        next = await nextDueSlot(optionsOf(world, max), next.search);
      }

      expect(isDueSlot(whole) && isDueSlot(next)).toBe(true);
      if (!isDueSlot(whole) || !isDueSlot(next)) return;
      expect([next.slotAt, next.dueAt]).toEqual([whole.slotAt, whole.dueAt]);
      expect(closed + next.skippedNonWorking).toBe(whole.skippedNonWorking);
    },
  );
});
