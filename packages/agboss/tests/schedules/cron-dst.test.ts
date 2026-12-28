/**
 * #1615 AC3: the slots of a cron around daylight-saving changes. The engine is a pure function of the instant it is
 * asked after — the application's `Clock` — so each case states its instants by hand and no test waits.
 * A local time in a spring-forward gap is the instant of the transition; a time that occurs twice is read on its first pass.
 */
import { describe, expect, it } from "vitest";
import { isCronProblem, parseCron } from "../../src/schedules/cron-parser.js";
import { CRON_HORIZON_DAYS, cronSlots } from "../../src/schedules/cron-slots.js";

/** The slots of `expression` in `zone` after `from`, as ISO instants, `count` of them. */
function slots(expression: string, zone: string, from: string, count: number): string[] {
  const spec = parseCron(expression);
  if (isCronProblem(spec)) throw new Error(spec.problem);
  const out: string[] = [];
  let at = Date.parse(from);
  for (let i = 0; i < count; i++) {
    const next = cronSlots(spec, zone).next(at);
    if (next === undefined) break;
    out.push(new Date(next).toISOString());
    at = next;
  }
  return out;
}

describe("#1615 cron slots", () => {
  it("steps through a plain zone and is strictly after its instant", () => {
    expect(slots("*/15 * * * *", "UTC", "2026-06-01T10:00:00.000Z", 3)).toEqual([
      "2026-06-01T10:15:00.000Z",
      "2026-06-01T10:30:00.000Z",
      "2026-06-01T10:45:00.000Z",
    ]);
    expect(slots("0 9 * * *", "UTC", "2026-06-01T08:59:59.999Z", 1)).toEqual([
      "2026-06-01T09:00:00.000Z",
    ]);
    expect(slots("0 9 * * *", "UTC", "2026-06-01T09:00:00.000Z", 1)).toEqual([
      "2026-06-02T09:00:00.000Z",
    ]);
  });

  it("reads the wall clock of the zone, a half-hour offset included", () => {
    expect(slots("0 9 * * *", "Asia/Kolkata", "2026-06-01T00:00:00.000Z", 1)).toEqual([
      "2026-06-01T03:30:00.000Z",
    ]);
    expect(slots("0 9 * * *", "America/New_York", "2026-01-15T00:00:00.000Z", 1)).toEqual([
      "2026-01-15T14:00:00.000Z",
    ]);
    expect(slots("0 9 * * *", "America/New_York", "2026-07-15T00:00:00.000Z", 1)).toEqual([
      "2026-07-15T13:00:00.000Z",
    ]);
  });

  it("fires a spring-forward gap time once, at the transition (New York 2026-03-08, 02:30 does not exist)", () => {
    expect(slots("30 2 * * *", "America/New_York", "2026-03-07T12:00:00.000Z", 3)).toEqual([
      "2026-03-08T07:00:00.000Z",
      "2026-03-09T06:30:00.000Z",
      "2026-03-10T06:30:00.000Z",
    ]);
  });

  it("collapses the gap's minutes into one slot, and one the cron also names at the boundary", () => {
    expect(slots("*/15 2 * * *", "America/New_York", "2026-03-08T06:59:00.000Z", 2)).toEqual([
      "2026-03-08T07:00:00.000Z",
      "2026-03-09T06:00:00.000Z",
    ]);
    expect(slots("0 2,3 * * *", "America/New_York", "2026-03-08T06:00:00.000Z", 2)).toEqual([
      "2026-03-08T07:00:00.000Z",
      "2026-03-09T06:00:00.000Z",
    ]);
    expect(slots("0 3 * * *", "America/New_York", "2026-03-08T06:00:00.000Z", 2)).toEqual([
      "2026-03-08T07:00:00.000Z",
      "2026-03-09T07:00:00.000Z",
    ]);
  });

  it("fires a gap time once in Berlin and Jerusalem too", () => {
    expect(slots("30 2 * * *", "Europe/Berlin", "2026-03-28T12:00:00.000Z", 2)).toEqual([
      "2026-03-29T01:00:00.000Z",
      "2026-03-30T00:30:00.000Z",
    ]);
    expect(slots("30 2 * * *", "Asia/Jerusalem", "2026-03-26T12:00:00.000Z", 2)).toEqual([
      "2026-03-27T00:00:00.000Z",
      "2026-03-27T23:30:00.000Z",
    ]);
  });

  it("fires a fall-back time once, on the first pass (New York 2026-11-01, 01:30 happens twice)", () => {
    expect(slots("30 1 * * *", "America/New_York", "2026-10-31T12:00:00.000Z", 3)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-02T06:30:00.000Z",
      "2026-11-03T06:30:00.000Z",
    ]);
    expect(slots("*/30 0-2 * * *", "America/New_York", "2026-11-01T03:59:00.000Z", 7)).toEqual([
      "2026-11-01T04:00:00.000Z",
      "2026-11-01T04:30:00.000Z",
      "2026-11-01T05:00:00.000Z",
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T07:00:00.000Z",
      "2026-11-01T07:30:00.000Z",
      "2026-11-02T05:00:00.000Z",
    ]);
  });

  it("fires a fall-back time once in Berlin (2026-10-25, 02:30 happens twice)", () => {
    expect(slots("30 2 * * *", "Europe/Berlin", "2026-10-24T12:00:00.000Z", 2)).toEqual([
      "2026-10-25T00:30:00.000Z",
      "2026-10-26T01:30:00.000Z",
    ]);
  });

  it("never asks after the second pass of an overlap to fire again", () => {
    expect(slots("30 1 * * *", "America/New_York", "2026-11-01T05:30:00.000Z", 1)).toEqual([
      "2026-11-02T06:30:00.000Z",
    ]);
    expect(slots("30 1 * * *", "America/New_York", "2026-11-01T06:00:00.000Z", 1)).toEqual([
      "2026-11-02T06:30:00.000Z",
    ]);
  });

  it("finds the leap day, also across the 2100 gap", () => {
    expect(slots("0 0 29 2 *", "UTC", "2026-01-01T00:00:00.000Z", 2)).toEqual([
      "2028-02-29T00:00:00.000Z",
      "2032-02-29T00:00:00.000Z",
    ]);
    expect(slots("0 0 29 2 *", "UTC", "2096-03-01T00:00:00.000Z", 1)).toEqual([
      "2104-02-29T00:00:00.000Z",
    ]);
  });

  it("finds nothing for a date that never exists", () => {
    expect(slots("0 0 31 2 *", "UTC", "2026-01-01T00:00:00.000Z", 1)).toEqual([]);
    expect(slots("0 0 31 4,6,9,11 *", "UTC", "2026-01-01T00:00:00.000Z", 1)).toEqual([]);
  });

  it("applies day-of-month AND day-of-week, or OR when both are restricted", () => {
    // OR: the 13th, or a Friday
    expect(slots("0 0 13 * 5", "UTC", "2026-12-01T00:00:00.000Z", 4)).toEqual([
      "2026-12-04T00:00:00.000Z",
      "2026-12-11T00:00:00.000Z",
      "2026-12-13T00:00:00.000Z",
      "2026-12-18T00:00:00.000Z",
    ]);
    // AND (a field starting with *): odd days that are Mondays
    expect(slots("0 0 */2 * 1", "UTC", "2026-12-01T00:00:00.000Z", 2)).toEqual([
      "2026-12-07T00:00:00.000Z",
      "2026-12-21T00:00:00.000Z",
    ]);
  });

  it("reads names, a range of weekdays and Sunday as 7", () => {
    expect(slots("0 9 * JAN-MAR MON-FRI", "UTC", "2026-12-31T00:00:00.000Z", 3)).toEqual([
      "2027-01-01T09:00:00.000Z",
      "2027-01-04T09:00:00.000Z",
      "2027-01-05T09:00:00.000Z",
    ]);
    expect(slots("0 0 * * 7", "UTC", "2026-12-23T00:00:00.000Z", 2)).toEqual([
      "2026-12-27T00:00:00.000Z",
      "2027-01-03T00:00:00.000Z",
    ]);
  });

  it("crosses a year end and a zone's date line", () => {
    expect(slots("59 23 31 12 *", "Pacific/Auckland", "2026-12-30T00:00:00.000Z", 1)).toEqual([
      "2026-12-31T10:59:00.000Z",
    ]);
    expect(slots("0 0 1 1 *", "UTC", "2026-12-31T23:59:59.999Z", 1)).toEqual([
      "2027-01-01T00:00:00.000Z",
    ]);
  });

  it("orders times of day regardless of the order in the expression", () => {
    const out = cronSlots(
      {
        minutes: new Set([30, 0]),
        hours: new Set([12, 8]),
        daysOfMonth: new Set([1]),
        months: new Set([6]),
        daysOfWeek: new Set([0, 1, 2, 3, 4, 5, 6]),
        dayFieldsOr: false,
      },
      "UTC",
    );
    const start = Date.parse("2026-06-01T00:00:00.000Z");
    const first = out.next(start);
    const second = out.next(first ?? start);
    const third = out.next(second ?? start);
    const fourth = out.next(third ?? start);

    expect(
      [first, second, third, fourth].map((t) =>
        t === undefined ? undefined : new Date(t).toISOString(),
      ),
    ).toEqual([
      "2026-06-01T08:00:00.000Z",
      "2026-06-01T08:30:00.000Z",
      "2026-06-01T12:00:00.000Z",
      "2026-06-01T12:30:00.000Z",
    ]);
  });

  it("searches through the exact CRON_HORIZON_DAYS boundary", () => {
    expect(CRON_HORIZON_DAYS).toBe(8 * 366 + 1);
    const wednesdayLeapDay = cronSlots(
      {
        minutes: new Set([0]),
        hours: new Set([0]),
        daysOfMonth: new Set([29]),
        months: new Set([2]),
        daysOfWeek: new Set([3]),
        dayFieldsOr: false,
      },
      "UTC",
    );
    const target = Date.parse("2108-02-29T00:00:00.000Z");
    const after = target - (CRON_HORIZON_DAYS - 1) * 86_400_000;

    expect(wednesdayLeapDay.next(after)).toBe(target);
  });

  it("includes the day after upTo during a 24-hour backward date-line jump (America/Sitka 1867)", () => {
    const spec = parseCron("0 0 * * *");
    if (isCronProblem(spec)) throw new Error(spec.problem);
    const result = cronSlots(spec, "America/Sitka").within(
      Date.parse("1867-10-18T00:00:00.000Z"),
      Date.parse("1867-10-19T06:00:00.000Z"),
    );
    expect(result.count).toBe(1);
    expect(result.latest).toBe(Date.parse("1867-10-18T09:01:13.000Z"));
  });
});
