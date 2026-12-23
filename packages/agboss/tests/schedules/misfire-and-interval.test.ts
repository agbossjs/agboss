/**
 * #1615 AC2: `every` slots are epoch-aligned; after downtime only the latest missed slot fires (within the grace, or
 * always for `CatchUpOne`), the rest are counted, the schedule goes on from the first slot after `now`. All instants
 * are given, so there is no clock to fake and nothing to wait for.
 */
import { describe, expect, it } from "vitest";
import { nextEverySlot } from "../../src/schedules/interval-slots.js";
import { planMisfire } from "../../src/schedules/misfire-plan.js";
import {
  DEFAULT_MISFIRE_GRACE,
  ScheduleMisfirePolicy,
} from "../../src/schedules/misfire-policy.js";

const MINUTE = 60_000;
const every = (ms: number) => (after: number) => nextEverySlot(ms, after);

describe("#1615 interval slots", () => {
  it("are the multiples of the interval since the epoch, strictly after the instant", () => {
    expect(nextEverySlot(10_000, 0)).toBe(10_000);
    expect(nextEverySlot(10_000, 9_999)).toBe(10_000);
    expect(nextEverySlot(10_000, 10_000)).toBe(20_000);
    expect(nextEverySlot(10_000, 1_766_500_000_123)).toBe(1_766_500_010_000);
    expect(nextEverySlot(7 * 3_600_000, Date.parse("2026-12-23T00:00:00.000Z"))).toBe(
      Date.parse("2026-12-23T03:00:00.000Z"),
    );
  });
});

describe("#1615 misfire plan", () => {
  const base = { nextRaw: every(MINUTE), grace: 15 * MINUTE };

  it("has a 15 minute default grace", () => {
    expect(DEFAULT_MISFIRE_GRACE).toBe(15 * MINUTE);
  });

  it("fires a slot that is due on time, and goes on from the next", () => {
    const plan = planMisfire({
      ...base,
      dueAt: 10 * MINUTE,
      now: 10 * MINUTE + 5,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ fire: 10 * MINUTE, missed: 0, next: 11 * MINUTE });
  });

  it("fires one run after a 12 hour outage of a 1-minute schedule, never 721", () => {
    const dueAt = 60 * MINUTE;
    const now = dueAt + 12 * 60 * MINUTE + 20_000;

    const plan = planMisfire({
      ...base,
      dueAt,
      now,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ fire: dueAt + 720 * MINUTE, missed: 720, next: dueAt + 721 * MINUTE });
  });

  it("fires none when even the latest missed slot is older than the grace (a half-hourly schedule, 12 h 20 min down)", () => {
    const dueAt = 30 * MINUTE;
    const now = dueAt + 12 * 60 * MINUTE + 20 * MINUTE;

    const plan = planMisfire({
      ...base,
      nextRaw: every(30 * MINUTE),
      dueAt,
      now,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ missed: 25, next: dueAt + 12 * 60 * MINUTE + 30 * MINUTE });
  });

  it("fires the latest missed slot when it is within the grace even after a long outage", () => {
    const dueAt = 60 * MINUTE;
    const now = dueAt + 12 * 60 * MINUTE + 2 * MINUTE + 20_000; // the latest slot is 2 minutes + 20 s old

    const plan = planMisfire({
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

  it("takes the grace inclusively", () => {
    const at = (age: number) =>
      planMisfire({
        ...base,
        nextRaw: every(20 * MINUTE),
        dueAt: 20 * MINUTE,
        now: 20 * MINUTE + age,
        policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
      });

    expect(at(15 * MINUTE).fire).toBe(20 * MINUTE);
    expect(at(15 * MINUTE + 1).fire).toBeUndefined();
    expect(at(15 * MINUTE + 1).missed).toBe(1);
  });

  it("CatchUpOne fires the latest missed slot however late, and counts the rest", () => {
    const dueAt = 60 * MINUTE;
    const now = dueAt + 5 * 60 * MINUTE + 30_000;

    const plan = planMisfire({ ...base, dueAt, now, policy: ScheduleMisfirePolicy.CatchUpOne });

    expect(plan).toEqual({
      fire: dueAt + 5 * 60 * MINUTE,
      missed: 300,
      next: dueAt + 5 * 60 * MINUTE + MINUTE,
    });
  });

  it("ends at the last slot of a cadence that has no more", () => {
    const finite = (after: number): number | undefined =>
      after < 30 * MINUTE ? 30 * MINUTE : undefined;

    const plan = planMisfire({
      nextRaw: finite,
      grace: 30_000,
      dueAt: 30 * MINUTE,
      now: 31 * MINUTE,
      policy: ScheduleMisfirePolicy.FireLatestWithinGrace,
    });

    expect(plan).toEqual({ missed: 1, next: undefined });
  });

  it("counts a slot exactly at now as due", () => {
    const plan = planMisfire({
      ...base,
      dueAt: 10 * MINUTE,
      now: 12 * MINUTE,
      policy: ScheduleMisfirePolicy.CatchUpOne,
    });

    expect(plan).toEqual({ fire: 12 * MINUTE, missed: 2, next: 13 * MINUTE });
  });
});
