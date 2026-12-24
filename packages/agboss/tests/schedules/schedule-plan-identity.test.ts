/**
 * #1615: the slot a plan fires is the one the row names, never one worked out from the time of the look: a deferred slot, a slot
 * that had come under another definition, and a search that needs several evaluations keep what they are.
 */
import { describe, expect, it } from "vitest";
import type { ScheduleRecord } from "../../src/infrastructure/schedule.repository.js";
import { CalendarProbes } from "../../src/schedules/calendar-probes.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import type { NextDueOptions } from "../../src/schedules/schedule-calendar.js";
import { storedNext } from "../../src/schedules/schedule-next.js";
import {
  schedulePlanOf,
  ScheduleSkipReason,
  type SchedulePlan,
} from "../../src/schedules/schedule-plan.js";
import { ScheduleCalendarPolicy } from "../../src/schedules/schedule-policies.js";
import { days } from "../../src/units/index.js";
import { at, dueAt, EVERY_MINUTE, MINUTE, PLAN_META, recordOf } from "./support/plan-data.js";

const HOUR = 60 * MINUTE;

/** A calendar's answers, in minutes, and how many questions one look has. */
const calendarOf = (opensAt: (minute: number) => number, max?: number): CalendarProbes =>
  new CalendarProbes(
    { nextWorkingAt: (time) => Promise.resolve(opensAt(time / MINUTE) * MINUTE) },
    max,
  );

const look = (
  now: number,
  record: Partial<ScheduleRecord>,
  options: NextDueOptions,
): Promise<SchedulePlan> =>
  schedulePlanOf({
    ...{ record: recordOf(record), meta: PLAN_META, options },
    ...{ now: Math.round(now * MINUTE), isActive: false },
  });

describe("#1615: a deferred slot", () => {
  /** Closed from minute 60 until 105; a slot every hour. */
  const deferring = (): NextDueOptions => ({
    slots: everySlots(HOUR),
    policy: ScheduleCalendarPolicy.NextWorkingInstant,
    calendar: calendarOf((minute) => (minute >= 60 && minute < 105 ? 105 : minute)),
  });

  it("is due at the calendar's opening and fires as the slot it is", async () => {
    const waiting = await look(61, { ...dueAt(60), lastSlotAt: at(0) }, deferring());
    expect(waiting.fire).toBeUndefined();
    expect([waiting.nextFireAt, waiting.nextSlotAt]).toEqual([105 * MINUTE, 60 * MINUTE]);

    const fires = await look(106, { ...dueAt(60, 105), lastSlotAt: at(0) }, deferring());
    expect(fires.fire).toEqual({ slotAt: 60 * MINUTE, isBufferedCatchUp: false });
    expect([fires.lastSlotAt, fires.nextSlotAt]).toEqual([60 * MINUTE, 120 * MINUTE]);
  });

  it("one that was looked at is not looked at again, whatever the row says is due", async () => {
    const plan = await look(106, { ...dueAt(60, 105), lastSlotAt: at(60) }, deferring());

    expect([plan.fire, plan.skipped]).toEqual([undefined, {}]);
    expect(plan.nextSlotAt).toBe(120 * MINUTE);
  });
});

describe("#1615: a slot that had come under another definition", () => {
  const hourly: NextDueOptions = { ...EVERY_MINUTE, slots: everySlots(HOUR) };

  it("fires when the new definition has it too, with the usual grace", async () => {
    const row = { ...dueAt(120), passedSlotAt: at(60), lastSlotAt: at(55) };

    expect((await look(70, row, hourly)).fire?.slotAt).toBe(60 * MINUTE);
    const late = await look(80, row, hourly);
    expect([late.fire, late.skipped]).toEqual([undefined, { misfire: 1 }]);
    expect([late.lastSlotAt, late.nextSlotAt]).toEqual([60 * MINUTE, 120 * MINUTE]);
  });

  it("else it is told as missed, and the schedule goes on with the declaration's next", async () => {
    const plan = await look(65, { ...dueAt(120), passedSlotAt: at(62) }, hourly);

    expect([plan.fire, plan.skipped]).toEqual([undefined, { misfire: 1 }]);
    expect([plan.lastSlotAt, plan.nextSlotAt, plan.passedSlotAt]).toEqual([
      62 * MINUTE,
      120 * MINUTE,
      undefined,
    ]);
  });

  it("is told as paused when it came due during a pause that was lifted without a catch-up", async () => {
    const resumed = { at: at(64), catchesUp: false };
    const row = { ...dueAt(120), resumed };

    expect((await look(65, { ...row, passedSlotAt: at(62) }, hourly)).skipped).toEqual({
      [ScheduleSkipReason.Paused]: 1,
    });
    const both = await look(65, { ...row, passedSlotAt: at(60) }, hourly);
    expect([both.fire, both.skipped]).toEqual([undefined, { paused: 1 }]);
  });

  it("one that was looked at already is nothing", async () => {
    const row = { ...dueAt(120), passedSlotAt: at(60), lastSlotAt: at(60) };
    const plan = await look(65, row, hourly);
    expect([plan.fire, plan.skipped]).toEqual([undefined, {}]);
  });
});

describe("#1615: a search longer than one look", () => {
  /** Every minute a closure of its own until `opensAt`: the worst a calendar can do. */
  const slow = (opensAt: number, max: number): NextDueOptions => ({
    ...{ ...EVERY_MINUTE, calendarSearchWindow: days(1) },
    calendar: calendarOf((minute) => (minute < opensAt ? minute + 0.5 : minute), max),
  });

  it("is due again at once, goes on from its place and fires the slot it finds late", async () => {
    let record: Partial<ScheduleRecord> = { ...dueAt(10), lastSlotAt: at(9) };
    let told = 0;
    const found: (number | undefined)[] = [];
    for (let step = 0; step < 40 && found.length === 0; step += 1) {
      const plan = await look(11, record, slow(100, 5));
      told += plan.skipped["non-working"] ?? 0;
      if (plan.search === undefined) found.push(plan.nextSlotAt);
      else expect(plan.nextFireAt).toBe(11 * MINUTE);
      record = { ...storedNext(plan), lastSlotAt: new Date(plan.lastSlotAt ?? 0) };
    }

    expect(found).toEqual([100 * MINUTE]);
    expect(told).toBe(90);
    const late = await look(101, record, slow(100, 5));
    expect([late.fire?.slotAt, late.skipped]).toEqual([101 * MINUTE, { misfire: 1 }]);
  });

  it("the last slot is asked about even when the search before it spent every question", async () => {
    const search = { slotAt: at(100), until: at(500) };
    const plan = await look(100, { nextFireAt: at(90), search }, slow(100, 1));

    expect(plan.fire?.slotAt).toBe(100 * MINUTE);
  });
});

describe("#1615: a calendar that gives no answer to go on from", () => {
  it("one that goes back parks the schedule at once, the slots that had come told as missed", async () => {
    const options = { ...EVERY_MINUTE, calendar: calendarOf((minute) => minute - 1) };
    const plan = await look(12, { ...dueAt(10), lastSlotAt: at(9) }, options);

    expect([plan.fire, plan.nextFireAt]).toEqual([undefined, undefined]);
    expect(plan.dormant).toEqual({ none: "calendar-goes-back", checkedUntil: 12 * MINUTE });
    expect(plan.skipped).toEqual({ misfire: 3 });
  });

  it.each([ScheduleCalendarPolicy.Skip, ScheduleCalendarPolicy.NextWorkingInstant])(
    "one that never opens again parks it (%s)",
    async (policy) => {
      const calendar = calendarOf(() => Number.POSITIVE_INFINITY);
      const plan = await look(12, dueAt(10), { ...EVERY_MINUTE, policy, calendar });

      expect([plan.fire, plan.nextFireAt]).toEqual([undefined, undefined]);
      expect(plan.dormant?.none).toBe("no-slot-within-window");
    },
  );
});
