/**
 * #1615 AC4, AC5: what one look at a due schedule decides, case by case. `schedule-plan-search.test.ts` leads the same plan
 * through random lives against an oracle.
 */
import { describe, expect, it } from "vitest";
import type { ScheduleRecord } from "../../src/infrastructure/schedule.repository.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import type { RawSlots } from "../../src/schedules/raw-slots.js";
import type { CalendarProbe } from "../../src/schedules/schedule-calendar.js";
import {
  planPastReserved,
  schedulePlanOf,
  type SchedulePlan,
  type SchedulePlanInput,
} from "../../src/schedules/schedule-plan.js";
import {
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import { minutes } from "../../src/units/index.js";
import { at, EVERY_MINUTE, MINUTE, PLAN_META, recordOf } from "./support/plan-data.js";

/** A look at a schedule of one slot a minute, due since minute 10; `now` in minutes. */
const planned = (
  now: number,
  {
    record,
    meta,
    ...rest
  }: Partial<Pick<SchedulePlanInput, "isActive" | "options">> & {
    readonly record?: Partial<ScheduleRecord>;
    readonly meta?: Partial<SchedulePlanInput["meta"]>;
  } = {},
): Promise<SchedulePlan> =>
  schedulePlanOf({
    record: recordOf({ nextFireAt: at(10), lastSlotAt: at(9), ...record }),
    meta: { ...PLAN_META, ...meta },
    options: EVERY_MINUTE,
    now: Math.round(now * MINUTE),
    isActive: false,
    ...rest,
  });

const HOURLY = { ...EVERY_MINUTE, slots: everySlots(60 * MINUTE) };

describe("#1615: the plan of one look", () => {
  it("nothing is due: nothing fires, nothing moves", async () => {
    expect(await planned(9.5)).toEqual({
      skipped: {},
      nextFireAt: 10 * MINUTE,
      lastSlotAt: 9 * MINUTE,
    });
  });

  it("a slot on time fires, and the schedule goes on to the next", async () => {
    expect(await planned(10)).toEqual({
      fire: { slotAt: 10 * MINUTE, isBufferedCatchUp: false },
      skipped: {},
      nextFireAt: 11 * MINUTE,
      lastSlotAt: 10 * MINUTE,
    });
  });

  it("after a long outage the latest slot alone fires, and the others are counted", async () => {
    const plan = await planned(1_000_000.5);

    expect(plan.fire).toEqual({ slotAt: 1_000_000 * MINUTE, isBufferedCatchUp: false });
    expect(plan.skipped).toEqual({ misfire: 999_990 });
    expect(plan.nextFireAt).toBe(1_000_001 * MINUTE);
  });

  it("the grace is met to the millisecond, and one past it drops the slot; CatchUpOne has none", async () => {
    const due = { record: { nextFireAt: at(60), lastSlotAt: at(0) }, options: HOURLY };

    expect((await planned(75, due)).fire?.slotAt).toBe(60 * MINUTE);
    const late = await planned(75 + 1 / MINUTE, due);
    expect(late.fire).toBeUndefined();
    expect(late.skipped).toEqual({ misfire: 1 });
    expect(late.nextFireAt).toBe(120 * MINUTE);
    const caught = { ...due, meta: { misfirePolicy: ScheduleMisfirePolicy.CatchUpOne } };
    expect((await planned(119, caught)).fire?.slotAt).toBe(60 * MINUTE);
  });

  it.each([
    [ScheduleOverlapPolicy.Skip, undefined, undefined, { overlap: 1 }],
    [ScheduleOverlapPolicy.BufferOne, undefined, 10 * MINUTE, {}],
    [ScheduleOverlapPolicy.AllowParallel, 10 * MINUTE, undefined, {}],
  ])("the active execution is not over: %s", async (overlapPolicy, fires, kept, skipped) => {
    const plan = await planned(10, { isActive: true, meta: { overlapPolicy } });

    expect(plan.fire?.slotAt).toBe(fires);
    expect(plan.bufferedSlotAt).toBe(kept);
    expect(plan.skipped).toEqual(skipped);
  });

  it("a kept slot fires whatever its age once the execution is over; a newer due one takes its place", async () => {
    const meta = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };

    const old = await planned(500, {
      meta,
      record: { nextFireAt: at(600), bufferedSlotAt: at(9) },
    });
    expect(old.fire).toEqual({ slotAt: 9 * MINUTE, isBufferedCatchUp: true });
    expect(old.nextFireAt).toBe(600 * MINUTE);

    const both = await planned(10, { meta, record: { bufferedSlotAt: at(9) } });
    expect(both.fire).toEqual({ slotAt: 10 * MINUTE, isBufferedCatchUp: false });
    expect([both.bufferedSlotAt, both.skipped]).toEqual([undefined, { overlap: 1 }]);

    const still = await planned(10, {
      ...{ meta, isActive: true, record: { bufferedSlotAt: at(9) } },
    });
    expect([still.bufferedSlotAt, still.skipped]).toEqual([10 * MINUTE, { overlap: 1 }]);
  });
});

describe("#1615: the plan after a pause was lifted", () => {
  it("what came due during it is passed over, what came due since is not", async () => {
    const resumed = { at: at(100.5), catchesUp: false };
    const plan = await planned(101, { record: { resumed } });
    expect(plan.fire?.slotAt).toBe(101 * MINUTE);
    expect(plan.skipped).toEqual({ paused: 91 });

    const quiet = await planned(100.7, { record: { resumed, bufferedSlotAt: at(9) } });
    expect([quiet.fire, quiet.bufferedSlotAt]).toEqual([undefined, undefined]);
    expect(quiet.skipped).toEqual({ paused: 92 });
    expect(quiet.nextFireAt).toBe(101 * MINUTE);
  });

  it("with catchUp the latest missed slot fires whatever its age, once", async () => {
    const plan = await planned(359, {
      options: HOURLY,
      record: {
        ...{ resumed: { at: at(300), catchesUp: true }, nextFireAt: at(60), lastSlotAt: at(0) },
      },
    });

    expect(plan.fire?.slotAt).toBe(300 * MINUTE);
    expect(plan.skipped).toEqual({ misfire: 4 });
    expect(plan.nextFireAt).toBe(360 * MINUTE);
  });
});

describe("#1615: the plan when no slot is to come", () => {
  it("a cadence with no slot left is over", async () => {
    const last: RawSlots = {
      next: (after) => (after < 10 * MINUTE ? 10 * MINUTE : undefined),
      within: (after, upTo) =>
        after < 10 * MINUTE && upTo >= 10 * MINUTE
          ? { count: 1, latest: 10 * MINUTE }
          : { count: 0, latest: undefined },
    };
    const over = await planned(10, { options: { ...EVERY_MINUTE, slots: last } });

    expect(over.fire?.slotAt).toBe(10 * MINUTE);
    expect(over.nextFireAt).toBeUndefined();
    expect(over.dormant).toEqual({ none: "no-raw-slot" });
  });

  it("a calendar with nothing open parks the schedule at the window's end, and is asked again from there", async () => {
    const opensAt = 100 * MINUTE;
    const shut: CalendarProbe = {
      nextWorkingAt: (time) => Promise.resolve(Math.max(time, opensAt)),
    };
    const calendarSearchWindow = minutes(50);
    const options = { ...EVERY_MINUTE, calendar: shut, calendarSearchWindow };
    const meta = { calendarSearchWindow };

    const closed = await planned(10, { options, meta });
    expect(closed.fire).toBeUndefined();
    expect(closed.nextFireAt).toBe(61 * MINUTE);
    expect(closed.dormant).toEqual({ none: "no-slot-within-window", checkedUntil: 61 * MINUTE });

    const parked = { nextFireAt: at(61), lastSlotAt: at(10) };
    const again = await planned(61, { options, meta, record: parked });
    expect([again.fire, again.dormant]).toEqual([undefined, undefined]);
    expect(again.nextFireAt).toBe(opensAt);
    const late = await planned(100, { options, meta, record: parked });
    expect(late.fire?.slotAt).toBe(opensAt);
  });
});

describe("#1615: the plan past a reserved slot", () => {
  const past = (record: Partial<ScheduleRecord>, slotAt: number): Promise<SchedulePlan> =>
    planPastReserved(
      { record: recordOf(record), meta: PLAN_META, options: EVERY_MINUTE },
      slotAt * MINUTE,
    );

  it("goes on from the reserved slot, the ones before it counted", async () => {
    expect(await past({ nextFireAt: at(10), lastSlotAt: at(9) }, 14)).toEqual({
      nextFireAt: 15 * MINUTE,
      lastSlotAt: 14 * MINUTE,
      skipped: { misfire: 4 },
    });
  });

  it("a kept slot that was reserved leaves the next one as it stood", async () => {
    const row = { nextFireAt: at(20), lastSlotAt: at(19), bufferedSlotAt: at(12) };

    expect(await past(row, 12)).toEqual({
      nextFireAt: 20 * MINUTE,
      lastSlotAt: 19 * MINUTE,
      skipped: {},
    });
  });

  it("a cadence with no next slot stays over", async () => {
    expect((await past({ lastSlotAt: at(9), bufferedSlotAt: at(9) }, 9)).nextFireAt).toBe(
      undefined,
    );
  });
});
