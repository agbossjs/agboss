/**
 * #1615 AC2: a cadence tells how many slots a span holds, and the latest of them, without stepping through each one — a
 * pod that comes back after a month answers at once. Held against the slots themselves, stepped one by one, over the
 * daylight-saving changes. The work is counted (time-zone questions), never timed.
 */
import { describe, expect, it } from "vitest";
import { isCronProblem, parseCron } from "../../src/schedules/cron-parser.js";
import { cronSlots } from "../../src/schedules/cron-slots.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import type { RawSlots, SlotSpan } from "../../src/schedules/raw-slots.js";

const DAY = 86_400_000;

function cron(expression: string, zone: string): RawSlots {
  const spec = parseCron(expression);
  if (isCronProblem(spec)) throw new Error(spec.problem);
  return cronSlots(spec, zone);
}

/** The span as the slots themselves say it, one `next` at a time. */
function walked(slots: RawSlots, after: number, upTo: number): SlotSpan {
  let count = 0;
  let latest: number | undefined;
  let slot = slots.next(after);
  while (slot !== undefined && slot <= upTo) {
    count++;
    latest = slot;
    slot = slots.next(slot);
  }
  return { count, latest };
}

describe("#1615 the slots of a span", () => {
  it.each([
    ["*/15 * * * *", "America/New_York", "2026-03-07T12:00:00.000Z"],
    ["*/15 * * * *", "America/New_York", "2026-10-31T12:00:00.000Z"],
    ["*/20 1,2,3 * * *", "Europe/Berlin", "2026-03-28T12:00:00.000Z"],
    ["*/20 1,2,3 * * *", "Europe/Berlin", "2026-10-24T12:00:00.000Z"],
    ["30 0 * * *", "America/Sao_Paulo", "2018-11-02T12:00:00.000Z"],
    ["0 */6 13 * 5", "Asia/Kolkata", "2026-02-01T00:00:00.000Z"],
    ["0 0 31 2 *", "UTC", "2026-02-01T00:00:00.000Z"],
  ])("%s in %s counts what stepping counts, across a clock change", (expression, zone, from) => {
    const slots = cron(expression, zone);
    const after = Date.parse(from);

    for (const span of [0, 3_600_000, DAY, 3 * DAY, 20 * DAY])
      expect(slots.within(after, after + span)).toEqual(walked(slots, after, after + span));
  });

  it("leaves the first instant out and takes the last one in", () => {
    const slots = cron("0 * * * *", "UTC");
    const ten = Date.parse("2026-06-01T10:00:00.000Z");
    const noon = Date.parse("2026-06-01T12:00:00.000Z");

    expect(slots.within(ten, noon)).toEqual({ count: 2, latest: noon });
    expect(slots.within(ten, noon - 1)).toEqual({ count: 1, latest: noon - 3_600_000 });
    expect(slots.within(noon, noon)).toEqual({ count: 0, latest: undefined });
  });

  it("counts the slots of an interval by arithmetic", () => {
    const slots = everySlots(10_000);

    expect(slots.next(10_000)).toBe(20_000);
    expect(slots.within(10_000, 40_000)).toEqual({ count: 3, latest: 40_000 });
    expect(slots.within(9_999, 39_999)).toEqual({ count: 3, latest: 30_000 });
    expect(slots.within(10_000, 19_999)).toEqual({ count: 0, latest: undefined });
    expect(slots.within(0, 365 * DAY)).toEqual({ count: 3_153_600, latest: 365 * DAY });
  });

  it("holds no slot in a span that ends before it starts, for either cadence", () => {
    const empty = { count: 0, latest: undefined };

    expect(everySlots(10_000).within(40_000, 10_000)).toEqual(empty);
    expect(cron("* * * * *", "UTC").within(10 * DAY, 2 * DAY)).toEqual(empty);
  });

  it("asks the time zone per stretch of days, never per slot: a year of a minute cron", () => {
    const slots = cron("* * * * *", "Pacific/Auckland");
    const limit = 5_000;
    const original = Object.getOwnPropertyDescriptor(
      Intl.DateTimeFormat.prototype,
      "formatToParts",
    );
    const originalFn = original?.value as Intl.DateTimeFormat["formatToParts"] | undefined;
    let calls = 0;
    Intl.DateTimeFormat.prototype.formatToParts = function (
      this: Intl.DateTimeFormat,
      date?: Date | number,
    ): Intl.DateTimeFormatPart[] {
      calls += 1;
      if (calls >= limit)
        throw new Error(`formatToParts called ${String(calls)} times (limit ${String(limit)})`);
      if (originalFn === undefined) throw new Error("expected original formatToParts");
      return originalFn.call(this, date);
    };
    const from = Date.parse("2031-01-01T00:00:00.000Z");

    try {
      const { count } = slots.within(from, from + 365 * DAY);

      // the hour the zone repeats in autumn fires on its first pass only
      expect(count).toBe(365 * 24 * 60 - 60);
      expect(calls).toBeLessThan(limit);
    } finally {
      if (original !== undefined)
        Object.defineProperty(Intl.DateTimeFormat.prototype, "formatToParts", original);
    }
  });
});
