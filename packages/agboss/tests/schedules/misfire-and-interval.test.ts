/**
 * #1615 AC2: `every` slots are epoch-aligned; after downtime only the latest missed slot fires (within the grace, or
 * always for `CatchUpOne`), the rest are counted, the schedule goes on from the first slot after `now`. All instants
 * are given, so there is no clock to fake and nothing to wait for.
 */
import { describe, expect, it } from "vitest";
import { everySlots } from "../../src/schedules/interval-slots.js";
import type { RawSlots } from "../../src/schedules/raw-slots.js";
import { schedulePlanOf } from "../../src/schedules/schedule-plan.js";
import {
  DEFAULT_MISFIRE_GRACE,
  ScheduleMisfirePolicy,
} from "../../src/schedules/schedule-policies.js";
import { ms } from "../../src/units/index.js";
import { EVERY_MINUTE, PLAN_META, recordOf } from "./support/plan-data.js";

const MINUTE = 60_000;

/** The plan of a row whose next slot is `dueAt`, as the numbers these cases are about. */
async function planMisfire(input: {
  readonly slots: RawSlots;
  readonly dueAt: number;
  readonly now: number;
  readonly grace: number;
  readonly policy: ScheduleMisfirePolicy;
}): Promise<{ fire?: number; missed: number; next: number | undefined }> {
  const { slots, dueAt, now, grace, policy } = input;
  const { fire, skipped, nextFireAt } = await schedulePlanOf({
    record: recordOf({ nextFireAt: new Date(dueAt), nextSlotAt: new Date(dueAt) }),
    meta: { ...PLAN_META, misfireGrace: ms(grace), misfirePolicy: policy },
    options: { ...EVERY_MINUTE, slots },
    ...{ now, isActive: false },
  });
  return {
    ...(fire === undefined ? {} : { fire: fire.slotAt }),
    ...{ missed: skipped.misfire ?? 0, next: nextFireAt },
  };
}

describe("#1615 interval slots", () => {
  it("are the multiples of the interval since the epoch, strictly after the instant", () => {
    expect(everySlots(10_000).next(0)).toBe(10_000);
    expect(everySlots(10_000).next(9_999)).toBe(10_000);
    expect(everySlots(10_000).next(10_000)).toBe(20_000);
    expect(everySlots(10_000).next(1_766_500_000_123)).toBe(1_766_500_010_000);
    expect(everySlots(7 * 3_600_000).next(Date.parse("2026-12-23T00:00:00.000Z"))).toBe(
      Date.parse("2026-12-23T03:00:00.000Z"),
    );
  });
});

describe("#1615 misfire plan", () => {
  const base = { slots: everySlots(MINUTE), grace: 15 * MINUTE };

  it("has a 15 minute default grace", () => {
    expect(DEFAULT_MISFIRE_GRACE).toBe(15 * MINUTE);
  });

  it("fires a slot that is due on time, and goes on from the next", async () => {
    const plan = await planMisfire({
      ...base,
      dueAt: 10 * MINUTE,
      now: 10 * MINUTE + 5,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ fire: 10 * MINUTE, missed: 0, next: 11 * MINUTE });
  });

  it("fires one run after a 12 hour outage of a 1-minute schedule, never 721", async () => {
    const dueAt = 60 * MINUTE;
    const now = dueAt + 12 * 60 * MINUTE + 20_000;

    const plan = await planMisfire({
      ...base,
      dueAt,
      now,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ fire: dueAt + 720 * MINUTE, missed: 720, next: dueAt + 721 * MINUTE });
  });

  it("fires none when even the latest missed slot is older than the grace (a half-hourly schedule, 12 h 20 min down)", async () => {
    const dueAt = 30 * MINUTE;
    const now = dueAt + 12 * 60 * MINUTE + 20 * MINUTE;

    const plan = await planMisfire({
      ...base,
      slots: everySlots(30 * MINUTE),
      dueAt,
      now,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ missed: 25, next: dueAt + 12 * 60 * MINUTE + 30 * MINUTE });
  });

  it("fires the latest missed slot when it is within the grace even after a long outage", async () => {
    const dueAt = 60 * MINUTE;
    const now = dueAt + 12 * 60 * MINUTE + 2 * MINUTE + 20_000; // the latest slot is 2 minutes + 20 s old

    const plan = await planMisfire({
      ...base,
      dueAt,
      now,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({
      fire: dueAt + 12 * 60 * MINUTE + 2 * MINUTE,
      missed: 722,
      next: dueAt + 12 * 60 * MINUTE + 3 * MINUTE,
    });
  });

  it("takes the grace inclusively", async () => {
    const at = (age: number) =>
      planMisfire({
        ...base,
        slots: everySlots(20 * MINUTE),
        dueAt: 20 * MINUTE,
        now: 20 * MINUTE + age,
        policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
      });

    expect((await at(15 * MINUTE)).fire).toBe(20 * MINUTE);
    expect((await at(15 * MINUTE + 1)).fire).toBeUndefined();
    expect((await at(15 * MINUTE + 1)).missed).toBe(1);
  });

  it("CatchUpOne fires the latest missed slot however late, and counts the rest", async () => {
    const dueAt = 60 * MINUTE;
    const now = dueAt + 5 * 60 * MINUTE + 30_000;

    const plan = await planMisfire({
      ...base,
      dueAt,
      now,
      policy: ScheduleMisfirePolicy.CatchUpOne,
    });

    expect(plan).toEqual({
      fire: dueAt + 5 * 60 * MINUTE,
      missed: 300,
      next: dueAt + 5 * 60 * MINUTE + MINUTE,
    });
  });

  it("ends at the last slot of a cadence that has no more", async () => {
    const finite: RawSlots = {
      next: (after) => (after < 30 * MINUTE ? 30 * MINUTE : undefined),
      within: () => ({ count: 0, latest: undefined }),
    };

    const plan = await planMisfire({
      slots: finite,
      grace: 30_000,
      dueAt: 30 * MINUTE,
      now: 31 * MINUTE,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ missed: 1, next: undefined });
  });

  it("counts a slot exactly at now as due", async () => {
    const plan = await planMisfire({
      ...base,
      dueAt: 10 * MINUTE,
      now: 12 * MINUTE,
      policy: ScheduleMisfirePolicy.CatchUpOne,
    });

    expect(plan).toEqual({ fire: 12 * MINUTE, missed: 2, next: 13 * MINUTE });
  });
});
