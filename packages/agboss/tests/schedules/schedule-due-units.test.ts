/**
 * Unit tests for `due-slots.ts`, `declared-schedule.ts`, `schedule-calendar.ts`, `calendar-probes.ts`,
 * `schedule-overlay.ts`, `schedule-next.ts`, and `schedule-cadence.ts` (#1615).
 */
import { describe, expect, it, vi } from "vitest";
import type { ScheduleRecord } from "../../src/infrastructure/schedule.repository.js";
import { CalendarProbes } from "../../src/schedules/calendar-probes.js";
import { declaredScheduleOf } from "../../src/schedules/declared-schedule.js";
import { CLOSURES_LOOKED_BEHIND, dueSlotsOf } from "../../src/schedules/due-slots.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import type { RawSlots } from "../../src/schedules/raw-slots.js";
import { slotsOf, slotsOfSpec } from "../../src/schedules/schedule-cadence.js";
import { nextDueSlot } from "../../src/schedules/schedule-calendar.js";
import { plannedNextOf } from "../../src/schedules/schedule-next.js";
import { withScheduleOverlay } from "../../src/schedules/schedule-overlay.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import { ScheduleTickDto } from "../../src/schedules/schedule-tick.dto.js";
import type { ScheduleMeta, ScheduleTick } from "../../src/schedules/schedule.decorator.js";
import { days, minutes } from "../../src/units/index.js";
import { WorkingWeek, Weekday } from "../../src/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const MINUTE = 60_000;
const BASE = Date.parse("2026-01-05T09:00:00.000Z");
const at = (mins: number): number => BASE + mins * MINUTE;

class FixtureStart {
  readonly isStart = true;
}
class FixtureDto {
  readonly isDto = true;
}

const baseMeta = (overrides: Partial<ScheduleMeta> = {}): ScheduleMeta =>
  asFixture<ScheduleMeta>({
    name: "unit-schedule",
    start: FixtureStart,
    every: minutes(10),
    whenNonWorking: ScheduleCalendarPolicy.Skip,
    calendarSearchWindow: days(1),
    maxCalendarProbes: 100,
    overlapPolicy: ScheduleOverlapPolicy.Skip,
    misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    misfireGrace: minutes(15),
    enabled: true,
    timeout: minutes(1),
    deps: [],
    ...overrides,
  });

const sampleTick: ScheduleTick = {
  scheduleName: "unit-schedule",
  scheduledFor: new Date(at(0)),
  firedAt: new Date(at(0)),
  timeZone: "UTC",
  isBufferedCatchUp: false,
  isManual: false,
};

describe("dueSlotsOf", () => {
  const slots = everySlots(MINUTE);

  it("finds the start of a closure by binary search in logarithmic probes and handles closure starting at from", async () => {
    // Slots 0..9 open, slots 10..30 closed until 40
    let asked = 0;
    const calendar = new CalendarProbes({
      nextWorkingAt(instant) {
        asked += 1;
        return Promise.resolve(instant >= at(10) && instant <= at(30) ? at(40) : instant);
      },
    });
    const skip = await dueSlotsOf(
      { slots, calendar, policy: ScheduleCalendarPolicy.Skip },
      at(0),
      at(30),
    );
    expect(skip.latest).toEqual({ slotAt: at(9), dueAt: at(9) });
    expect(skip.closed).toBe(21);
    expect(skip.passed).toBe(31);
    expect(skip.lastSlotAt).toBe(at(30));
    expect(asked).toBeLessThan(12);

    // Closure starting right at `from` with multiple slots: returns from without binary search
    let fromAsked = 0;
    const fromClosed = new CalendarProbes({
      nextWorkingAt() {
        fromAsked += 1;
        return Promise.resolve(at(40));
      },
    });
    const allClosed = await dueSlotsOf(
      { slots, calendar: fromClosed, policy: ScheduleCalendarPolicy.Skip, calendarSearchWindow: 0 },
      at(0),
      at(30),
    );
    expect(allClosed.latest).toBeUndefined();
    expect(allClosed.closed).toBe(31);
    expect(allClosed.passed).toBe(31);
    expect(fromAsked).toBe(3);

    // When from === closed (now === from), firstOfClosure returns without probing `from` again
    let singleAsked = 0;
    const singleClosed = new CalendarProbes({
      nextWorkingAt() {
        singleAsked += 1;
        return Promise.resolve(at(40));
      },
    });
    const single = await dueSlotsOf(
      {
        slots,
        calendar: singleClosed,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: 0,
      },
      at(0),
      at(0),
    );
    expect(single.latest).toBeUndefined();
    expect(single.closed).toBe(1);
    // 1 in latestOpen + 0 in firstOfClosure (from === closed) + 1 in nextDueSlot = 2 (mutant would call 3)
    expect(singleAsked).toBe(2);
  });

  it("handles gaps in raw slots during binary search and defers closures under NextWorkingInstant", async () => {
    // Sparse raw slots: 0, 2, 100
    const sparse: RawSlots = {
      next: (after) => [at(0), at(2), at(100)].find((v) => v > after),
      within(after, upTo) {
        const list = [at(0), at(2), at(100)].filter((v) => v > after && v <= upTo);
        return { count: list.length, latest: list.at(-1) };
      },
    };
    const calendar = new CalendarProbes({
      nextWorkingAt: (instant) => Promise.resolve(instant === at(100) ? at(200) : instant),
    });
    const deferred = await dueSlotsOf(
      { slots: sparse, calendar, policy: ScheduleCalendarPolicy.NextWorkingInstant },
      at(0),
      at(100),
    );
    expect(deferred.latest).toEqual({ slotAt: at(2), dueAt: at(2) });
    expect(deferred.lastSlotAt).toBe(at(2));
    expect(deferred.closed).toBe(0);
    expect(deferred.passed).toBe(2);
  });

  it("stops looking behind after CLOSURES_LOOKED_BEHIND closures or when probes are spent", async () => {
    // 25 distinct closures (each slot opens at slot + 1000 min so each forms its own closure)
    let asked = 0;
    const many = new CalendarProbes(
      {
        nextWorkingAt(instant) {
          asked += 1;
          return Promise.resolve(instant + 1_000 * MINUTE);
        },
      },
      1_000,
    );
    const result = await dueSlotsOf(
      { slots, calendar: many, policy: ScheduleCalendarPolicy.Skip, calendarSearchWindow: 0 },
      at(0),
      at(CLOSURES_LOOKED_BEHIND + 5),
    );
    expect(result.latest).toBeUndefined();
    expect(result.closed).toBe(CLOSURES_LOOKED_BEHIND);
    expect(asked).toBeLessThan(CLOSURES_LOOKED_BEHIND * 8);

    // maxCalendarProbes: 1 stops after look 0 even before CLOSURES_LOOKED_BEHIND
    let oneAsked = 0;
    const spentAfterOne = new CalendarProbes(
      {
        nextWorkingAt(instant) {
          oneAsked += 1;
          return Promise.resolve(instant + 1_000 * MINUTE);
        },
      },
      1,
    );
    // maxCalendarProbes: 1 stops after look 0 (closed count is 1, never walks behind to slot 4..0)
    const stopped = await dueSlotsOf(
      { slots, calendar: spentAfterOne, policy: ScheduleCalendarPolicy.Skip },
      at(0),
      at(5),
    );
    expect(stopped.latest).toBeUndefined();
    expect(stopped.closed).toBe(1);
    expect(oneAsked).toBeLessThan(6);

    // Already-spent calendar still asks look 0
    const preSpent = new CalendarProbes(
      {
        nextWorkingAt: (instant) => Promise.resolve(instant),
      },
      0,
    );
    expect(preSpent.isSpent).toBe(true);
    const lookZero = await dueSlotsOf(
      { slots, calendar: preSpent, policy: ScheduleCalendarPolicy.Skip },
      at(0),
      at(2),
    );
    expect(lookZero.latest).toEqual({ slotAt: at(2), dueAt: at(2) });
  });
});

describe("schedule-calendar, calendar-probes, overlay, next, cadence", () => {
  it("reports no-slot-within-window when working > until or when raw slots run out", async () => {
    const slots = everySlots(10 * MINUTE);
    const calendar = new CalendarProbes({
      nextWorkingAt: () => Promise.resolve(at(200)),
    });
    expect(
      await nextDueSlot(
        {
          slots,
          calendar,
          policy: ScheduleCalendarPolicy.Skip,
          calendarSearchWindow: 30 * MINUTE,
        },
        at(0),
      ),
    ).toStrictEqual({ none: "no-slot-within-window", checkedUntil: at(40) });

    // Finite raw slots that end after one closed slot
    const oneSlot: RawSlots = {
      next: (after) => (after < at(10) ? at(10) : undefined),
      within(after, upTo) {
        const hit = at(10) > after && at(10) <= upTo;
        return { count: hit ? 1 : 0, latest: hit ? at(10) : undefined };
      },
    };
    const closes = new CalendarProbes({
      nextWorkingAt: (instant) => Promise.resolve(instant === at(10) ? at(20) : instant),
    });
    expect(
      await nextDueSlot(
        {
          slots: oneSlot,
          calendar: closes,
          policy: ScheduleCalendarPolicy.Skip,
          calendarSearchWindow: 60 * MINUTE,
        },
        at(0),
      ),
    ).toStrictEqual({ none: "no-slot-within-window", checkedUntil: at(70) });
  });

  it("coalesces NextWorkingInstant only when the closed slot is alone before working", async () => {
    const slots = everySlots(10 * MINUTE);
    // Slot 10 deferred to 25 passes slot 20, so slot 10 is NOT alone — slot 20 fires deferred to 25
    const calendar = new CalendarProbes({
      nextWorkingAt: (instant) => Promise.resolve(instant <= at(20) ? at(25) : instant),
    });
    const next = await nextDueSlot(
      {
        slots,
        calendar,
        policy: ScheduleCalendarPolicy.NextWorkingInstant,
        calendarSearchWindow: 60 * MINUTE,
      },
      at(0),
    );
    expect(next).toEqual({
      slotAt: at(20),
      dueAt: at(25),
      skippedNonWorking: 0,
      coalesced: 1,
    });
  });

  it("yields the event loop once every 20 probes", async () => {
    const spy = vi.spyOn(globalThis, "setImmediate");
    try {
      const probes = new CalendarProbes(
        { nextWorkingAt: (instant) => Promise.resolve(instant) },
        100,
      );
      for (let i = 0; i < 25; i += 1) await probes.nextWorkingAt(at(i));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("plannedNextOf keeps explicit nextFireAt: undefined when parked", () => {
    expect(plannedNextOf({ none: "no-raw-slot" }, at(0))).toStrictEqual({ nextFireAt: undefined });
  });

  it("withScheduleOverlay removes the replaced cadence key", () => {
    const cron: ScheduleMeta = baseMeta({ cron: "0 9 * * *", timeZone: "UTC", every: undefined });
    const overEvery = withScheduleOverlay(cron, { every: minutes(5) });
    expect(overEvery.every).toBe(minutes(5));
    expect("cron" in overEvery).toBe(true);
    expect(overEvery.cron).toBeUndefined();

    const overSame = withScheduleOverlay(cron, { enabled: false });
    expect(overSame.cron).toBe("0 9 * * *");
    expect(overSame.enabled).toBe(false);
    expect("undefined" in overSame).toBe(false);
  });

  it("slotsOf throws for missing interval or invalid cron", () => {
    expect(() => slotsOf({ cron: undefined, every: undefined })).toThrow(
      "a schedule without a cron has an interval",
    );
    expect(() => slotsOf({ cron: "not a cron", timeZone: "UTC" })).toThrow(
      'a cron has 5 fields, "not a cron" has 3',
    );
    expect(slotsOfSpec("x every 1000 ms")).toBeUndefined();
    expect(slotsOfSpec("every 0 ms")).toBeUndefined();
  });
});

describe("declaredScheduleOf", () => {
  const run = <T>(work: () => Promise<T>): Promise<T> => work();

  it("resolves input from static input, ScheduleTickDto, or empty object", async () => {
    const withStatic = declaredScheduleOf({
      meta: baseMeta({ input: { x: 1 } }),
      workflow: "w",
      start: "s",
      startInput: ScheduleTickDto,
      calendar: undefined,
      buildInput: undefined,
    });
    expect(await withStatic.inputOf(sampleTick)).toEqual({ x: 1 });

    const withTick = declaredScheduleOf({
      meta: baseMeta(),
      workflow: "w",
      start: "s",
      startInput: ScheduleTickDto,
      calendar: undefined,
      buildInput: undefined,
    });
    expect(await withTick.inputOf(sampleTick)).toEqual({
      scheduleName: "unit-schedule",
      scheduledFor: new Date(at(0)).toISOString(),
      firedAt: new Date(at(0)).toISOString(),
      timeZone: "UTC",
    });

    const withEmpty = declaredScheduleOf({
      meta: baseMeta(),
      workflow: "w",
      start: "s",
      startInput: FixtureDto,
      calendar: undefined,
      buildInput: undefined,
    });
    expect(await withEmpty.inputOf(sampleTick)).toEqual({});
  });

  it("builds definitions with/without calendars, handles dormant and pre-calendar definitions, and compares rows strictly", async () => {
    const plain = declaredScheduleOf({
      meta: baseMeta(),
      workflow: "w",
      start: "s",
      startInput: ScheduleTickDto,
      calendar: undefined,
      buildInput: undefined,
    });
    expect(plain.searchIn({ run }).calendar).toBeUndefined();
    const activeDef = await plain.definitionAt(new Date(at(0)), { run });
    expect("dormant" in activeDef).toBe(false);
    expect(activeDef.definition.calendar).toBe("none");
    expect(activeDef.definition.nextFireAt?.getTime()).toBe(at(10));

    const pre = plain.definitionBeforeCalendar(new Date(at(0)));
    expect(pre.nextFireAt?.getTime()).toBe(at(10));
    expect(pre.nextSlotAt?.getTime()).toBe(at(10));

    expect(plain.isAsStored(asFixture<ScheduleRecord>({ ...activeDef.definition }))).toBe(true);
    expect(
      plain.isAsStored(asFixture<ScheduleRecord>({ ...activeDef.definition, cadence: "other" })),
    ).toBe(false);

    const closed = declaredScheduleOf({
      meta: baseMeta({
        calendar: WorkingWeek.of({
          timeZone: "UTC",
          days: [Weekday.Monday],
          hours: [{ from: "09:00", to: "17:00" }],
        }),
        calendarSearchWindow: minutes(30),
      }),
      workflow: "w",
      start: "s",
      startInput: ScheduleTickDto,
      calendar: {
        name: "closed-calendar",
        handler: {
          addWorkingTime: () => Promise.resolve(new Date(at(1_000))),
        },
        timeout: minutes(1),
      },
      buildInput: undefined,
    });
    expect(closed.searchIn({ run }).calendar).toBeDefined();
    const dormantDef = await closed.definitionAt(new Date(at(0)), { run });
    expect(dormantDef.dormant).toEqual({
      none: "no-slot-within-window",
      checkedUntil: at(40),
    });
    expect(dormantDef.definition.calendar).toContain("skip, within");
  });
});
