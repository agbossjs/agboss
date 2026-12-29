/**
 * #1615 AC3: a slot against a working calendar. `Skip` drops a slot outside working time; `NextWorkingInstant` defers
 * it to the next working instant and, when that instant reaches the next slot, folds it into that slot (never two
 * bursts at Monday 09:00). Fixed instants, the calendar a real `WorkingWeek` (Berlin, Monday-Friday 09:00-17:00).
 */
import { describe, expect, it } from "vitest";
import { Weekday, WorkingWeek, type WorkingCalendarHandler } from "../../src/index.js";
import { isCronProblem, parseCron } from "../../src/schedules/cron-parser.js";
import { cronSlots } from "../../src/schedules/cron-slots.js";
import type { RawSlots } from "../../src/schedules/raw-slots.js";
import {
  calendarProbeOf,
  CalendarProbes,
  type CalendarProbe,
} from "../../src/schedules/calendar-probes.js";
import { isDueSlot, nextDueSlot } from "../../src/schedules/schedule-calendar.js";
import {
  DEFAULT_CALENDAR_SEARCH_WINDOW,
  ScheduleCalendarPolicy,
} from "../../src/schedules/schedule-policies.js";

const OFFICE = WorkingWeek.of({
  timeZone: "Europe/Berlin",
  days: [Weekday.Monday, Weekday.Tuesday, Weekday.Wednesday, Weekday.Thursday, Weekday.Friday],
  hours: [{ from: "09:00", to: "17:00" }],
});

function rawOf(expression: string, zone: string): RawSlots {
  const spec = parseCron(expression);
  if (isCronProblem(spec)) throw new Error(spec.problem);
  return cronSlots(spec, zone);
}

/** The slots a function gives one by one, as a cadence. */
const steppedBy = (next: (after: number) => number | undefined): RawSlots => ({
  next,
  within(after, upTo) {
    if (!Number.isFinite(upTo))
      throw new Error(`within() called with non-finite upTo: ${String(upTo)}`);
    let count = 0;
    let latest: number | undefined;
    for (let slot = next(after); slot !== undefined && slot <= upTo; slot = next(slot)) {
      count++;
      latest = slot;
    }
    return { count, latest };
  },
});

/** The probes of one evaluation. */
const probesOf = (probe: CalendarProbe, max?: number): CalendarProbes =>
  new CalendarProbes(probe, max);

const iso = (ms: number | undefined): string | undefined =>
  ms === undefined ? undefined : new Date(ms).toISOString();

async function due(
  expression: string,
  zone: string,
  policy: ScheduleCalendarPolicy,
  after: string,
  calendar: CalendarProbe | null = calendarProbeOf(OFFICE, "default"),
) {
  const slot = await nextDueSlot(
    {
      slots: rawOf(expression, zone),
      policy,
      ...(calendar === null ? {} : { calendar: probesOf(calendar) }),
    },
    Date.parse(after),
  );
  return isDueSlot(slot) ? { ...slot, slotAt: iso(slot.slotAt), dueAt: iso(slot.dueAt) } : slot;
}

describe("#1615 calendar probe", () => {
  it("asks for one working millisecond of the tenant, and answers the instant itself when it is working", async () => {
    const asked: { from: number; unit: string; amount: number; tenantId: string }[] = [];
    const handler: WorkingCalendarHandler = {
      addWorkingTime(request) {
        asked.push({
          from: request.from.getTime(),
          unit: request.amount.unit,
          amount: request.amount.amount,
          tenantId: request.tenantId,
        });
        return new Date(request.from.getTime() + 1);
      },
    };

    const answer = await calendarProbeOf(handler, "acme").nextWorkingAt(1_000);

    expect(answer).toBe(1_000);
    expect(asked).toEqual([{ from: 1_000, unit: "ms", amount: 1, tenantId: "acme" }]);
  });

  it("answers the opening instant for an instant outside working time, on the real week", async () => {
    const probe = calendarProbeOf(OFFICE, "default");

    // Friday 17:00 local (16:00Z) is closed: the week opens Monday 09:00 local (08:00Z)
    expect(iso(await probe.nextWorkingAt(Date.parse("2026-01-09T16:00:00.000Z")))).toBe(
      "2026-01-12T08:00:00.000Z",
    );
    // the last millisecond of the shift is working, the opening instant itself is working
    expect(iso(await probe.nextWorkingAt(Date.parse("2026-01-09T15:59:59.999Z")))).toBe(
      "2026-01-09T15:59:59.999Z",
    );
    expect(iso(await probe.nextWorkingAt(Date.parse("2026-01-12T08:00:00.000Z")))).toBe(
      "2026-01-12T08:00:00.000Z",
    );
  });
});

describe("#1615 slots against a calendar", () => {
  it("fires a working slot as it is, with either policy", async () => {
    for (const policy of [ScheduleCalendarPolicy.Skip, ScheduleCalendarPolicy.NextWorkingInstant])
      expect(await due("0 * * * *", "UTC", policy, "2026-01-09T14:59:00.000Z")).toEqual({
        slotAt: "2026-01-09T15:00:00.000Z",
        dueAt: "2026-01-09T15:00:00.000Z",
        skippedNonWorking: 0,
        coalesced: 0,
      });
  });

  it("fires every slot with no calendar", async () => {
    expect(
      await due("0 * * * *", "UTC", ScheduleCalendarPolicy.Skip, "2026-01-10T03:30:00.000Z", null),
    ).toEqual({
      slotAt: "2026-01-10T04:00:00.000Z",
      dueAt: "2026-01-10T04:00:00.000Z",
      skippedNonWorking: 0,
      coalesced: 0,
    });
  });

  it("Skip drops the closed slots and counts them (Friday evening to Monday: 64 hourly slots)", async () => {
    expect(
      await due("0 * * * *", "UTC", ScheduleCalendarPolicy.Skip, "2026-01-09T15:00:00.000Z"),
    ).toEqual({
      slotAt: "2026-01-12T08:00:00.000Z",
      dueAt: "2026-01-12T08:00:00.000Z",
      skippedNonWorking: 64,
      coalesced: 0,
    });
  });

  it("Skip lands past the first opening when the slots miss it, and walks on over a second closure", async () => {
    // daily 08:30 local: closed before opening; Saturday and Sunday closed: Monday 08:30 is closed too
    expect(
      await due(
        "30 8 * * *",
        "Europe/Berlin",
        ScheduleCalendarPolicy.Skip,
        "2026-01-08T12:00:00.000Z",
      ),
    ).toEqual({
      none: "no-slot-within-window",
      // the window is 366 days from the FIRST raw slot (Friday 08:30 local), never from `after`
      checkedUntil: Date.parse("2026-01-09T07:30:00.000Z") + 366 * 86_400_000,
    });
  });

  it("Skip finds the slot that falls inside a later opening", async () => {
    // daily 10:00 local: Friday is working; Saturday, Sunday dropped; Monday fires
    expect(
      await due(
        "0 10 * * *",
        "Europe/Berlin",
        ScheduleCalendarPolicy.Skip,
        "2026-01-09T09:30:00.000Z",
      ),
    ).toEqual({
      slotAt: "2026-01-12T09:00:00.000Z",
      dueAt: "2026-01-12T09:00:00.000Z",
      skippedNonWorking: 2,
      coalesced: 0,
    });
  });

  it("NextWorkingInstant folds every closed hourly slot into the Monday opening slot", async () => {
    expect(
      await due(
        "0 * * * *",
        "UTC",
        ScheduleCalendarPolicy.NextWorkingInstant,
        "2026-01-09T15:00:00.000Z",
      ),
    ).toEqual({
      slotAt: "2026-01-12T08:00:00.000Z",
      dueAt: "2026-01-12T08:00:00.000Z",
      skippedNonWorking: 0,
      coalesced: 64,
    });
  });

  it("NextWorkingInstant defers a slot to the opening when the next slot is later", async () => {
    // daily 08:30 local: Friday 08:30 is before opening, deferred to 09:00 (08:00Z), the next slot is tomorrow
    expect(
      await due(
        "30 8 * * *",
        "Europe/Berlin",
        ScheduleCalendarPolicy.NextWorkingInstant,
        "2026-01-08T12:00:00.000Z",
      ),
    ).toEqual({
      slotAt: "2026-01-09T07:30:00.000Z",
      dueAt: "2026-01-09T08:00:00.000Z",
      skippedNonWorking: 0,
      coalesced: 0,
    });
  });

  it("NextWorkingInstant folds a weekend's slots into Monday's, which is deferred alone", async () => {
    expect(
      await due(
        "30 8 * * *",
        "Europe/Berlin",
        ScheduleCalendarPolicy.NextWorkingInstant,
        "2026-01-09T12:00:00.000Z",
      ),
    ).toEqual({
      slotAt: "2026-01-12T07:30:00.000Z",
      dueAt: "2026-01-12T08:00:00.000Z",
      skippedNonWorking: 0,
      coalesced: 2,
    });
  });
});

describe("#1615 r3: a cron of rare dates whose first one is closed", () => {
  const search = (expression: string, after: string, window?: number) =>
    nextDueSlot(
      {
        slots: rawOf(expression, "Europe/Berlin"),
        policy: ScheduleCalendarPolicy.Skip,
        calendar: new CalendarProbes(calendarProbeOf(OFFICE, "default")),
        ...(window === undefined ? {} : { calendarSearchWindow: window }),
      },
      Date.parse(after),
    );

  it("Skip goes on through the window to the next open date, over every closed one on the way", async () => {
    // the first of a month at 10:00: 1 August 2026 is a Saturday, 1 September a Tuesday
    expect(await search("0 10 1 * *", "2026-07-20T00:00:00.000Z")).toEqual({
      slotAt: Date.parse("2026-09-01T08:00:00.000Z"),
      dueAt: Date.parse("2026-09-01T08:00:00.000Z"),
      skippedNonWorking: 1,
      coalesced: 0,
    });
    // twice a year: 1 May 2027 is a Saturday, 1 November 2027 a Monday
    expect(await search("0 10 1 5,11 *", "2027-01-01T00:00:00.000Z")).toMatchObject({
      slotAt: Date.parse("2027-11-01T09:00:00.000Z"),
      skippedNonWorking: 1,
    });
    // once a year: 13 June 2026 is a Saturday, 13 June 2027 a Sunday; the window of three years reaches Tuesday, 13 June 2028
    expect(
      await search("0 10 13 6 *", "2026-01-01T00:00:00.000Z", 3 * 366 * 86_400_000),
    ).toMatchObject({
      slotAt: Date.parse("2028-06-13T08:00:00.000Z"),
      skippedNonWorking: 2,
    });
  });

  it("a date past the window is not found, and by a longer window it is", async () => {
    // 29 February 2032 is a Sunday; the next one, 2036, is a Friday and four years past a window of one
    const parked = await search("0 10 29 2 *", "2031-01-01T00:00:00.000Z");
    const first = Date.parse("2032-02-29T09:00:00.000Z");
    expect(parked).toEqual({
      none: "no-slot-within-window",
      checkedUntil: first + 366 * 86_400_000,
    });

    const longer = await search("0 10 29 2 *", "2031-01-01T00:00:00.000Z", 5 * 366 * 86_400_000);

    expect(longer).toMatchObject({ slotAt: Date.parse("2036-02-29T09:00:00.000Z") });
  });
});

describe("#1615 slots against a probe, by hand", () => {
  /** Working time `[from, to)` pairs. */
  const probeOf = (...open: [number, number][]): CalendarProbe => ({
    nextWorkingAt: (at) => {
      const reaching = open.find(([, to]) => at < to);
      return Promise.resolve(
        reaching === undefined ? Number.POSITIVE_INFINITY : Math.max(at, reaching[0]),
      );
    },
  });
  const every10 = (after: number): number | undefined =>
    after < 100 ? Math.floor(after / 10) * 10 + 10 : undefined;

  it("Skip is done when the slots run out before the calendar opens", async () => {
    const slot = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.Skip,
        calendar: probesOf(probeOf([500, 600])),
        calendarSearchWindow: 200,
      },
      0,
    );

    expect(slot).toEqual({ none: "no-slot-within-window", checkedUntil: 210 });
  });

  it("Skip counts each slot before the opening, and a landing slot that is closed again is skipped too", async () => {
    // open [30, 41) and [60, 71): slots 10, 20 closed (2); 30 and 40 open: the first is returned
    const first = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.Skip,
        calendar: probesOf(probeOf([30, 41], [60, 71])),
      },
      0,
    );
    expect(first).toEqual({ slotAt: 30, dueAt: 30, skippedNonWorking: 2, coalesced: 0 });

    // after 40: 50 is closed, the opening is 60, which a slot lands on
    const second = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.Skip,
        calendar: probesOf(probeOf([30, 41], [60, 71])),
      },
      40,
    );
    expect(second).toEqual({ slotAt: 60, dueAt: 60, skippedNonWorking: 1, coalesced: 0 });

    // an opening of [35, 38) holds no slot: 10..30 closed, 40 closed, ... exhausted
    const none = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.Skip,
        calendar: probesOf(probeOf([35, 38], [95, 96])),
        calendarSearchWindow: 200,
      },
      0,
    );
    expect(none).toEqual({ none: "no-slot-within-window", checkedUntil: 210 });
  });

  it("NextWorkingInstant defers the last slot, which has no next slot to be folded into", async () => {
    const slot = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.NextWorkingInstant,
        calendar: probesOf(probeOf([500, 600])),
      },
      90,
    );

    expect(slot).toEqual({ slotAt: 100, dueAt: 500, skippedNonWorking: 0, coalesced: 0 });
  });

  it("NextWorkingInstant folds a slot into the next when the opening is exactly the next slot", async () => {
    const slot = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.NextWorkingInstant,
        calendar: probesOf(probeOf([20, 100])),
      },
      0,
    );

    expect(slot).toEqual({ slotAt: 20, dueAt: 20, skippedNonWorking: 0, coalesced: 1 });
  });

  it("NextWorkingInstant keeps a deferral that lands before the next slot", async () => {
    const slot = await nextDueSlot(
      {
        slots: steppedBy(every10),
        policy: ScheduleCalendarPolicy.NextWorkingInstant,
        calendar: probesOf(probeOf([19, 100])),
      },
      0,
    );

    expect(slot).toEqual({ slotAt: 10, dueAt: 19, skippedNonWorking: 0, coalesced: 0 });
  });

  it("ends the search after the window when every slot is closed, however many there are", async () => {
    const closed: CalendarProbe = {
      nextWorkingAt: () => Promise.resolve(Number.POSITIVE_INFINITY),
    };
    const every10 = (after: number): number => Math.floor(after / 10) * 10 + 10;

    for (const policy of [ScheduleCalendarPolicy.Skip, ScheduleCalendarPolicy.NextWorkingInstant])
      expect(
        await nextDueSlot(
          {
            slots: steppedBy(every10),
            policy,
            calendar: probesOf(closed),
            calendarSearchWindow: 100,
          },
          0,
        ),
      ).toEqual({ none: "no-slot-within-window", checkedUntil: 110 });
  });

  it("anchors the window at the first raw slot, and looks a slot up on the window's last instant", async () => {
    // slots 100 and then 200 (the first slot + 100 = the last instant of the window) and 201
    const probe: CalendarProbe = { nextWorkingAt: (at) => Promise.resolve(at === 100 ? 150 : at) };
    const run = (second: number) =>
      nextDueSlot(
        {
          slots: steppedBy((after) => (after < 100 ? 100 : after < second ? second : undefined)),
          policy: ScheduleCalendarPolicy.Skip,
          calendar: probesOf(probe),
          calendarSearchWindow: 100,
        },
        0,
      );

    expect(await run(200)).toEqual({ slotAt: 200, dueAt: 200, skippedNonWorking: 1, coalesced: 0 });
    expect(await run(201)).toEqual({ none: "no-slot-within-window", checkedUntil: 200 });
  });

  it("gives the default window of 366 days", async () => {
    const closed: CalendarProbe = {
      nextWorkingAt: () => Promise.resolve(Number.POSITIVE_INFINITY),
    };

    expect(
      await nextDueSlot(
        {
          slots: steppedBy((after) => after + 86_400_000),
          policy: ScheduleCalendarPolicy.NextWorkingInstant,
          calendar: probesOf(closed),
        },
        0,
      ),
    ).toEqual({ none: "no-slot-within-window", checkedUntil: 367 * 86_400_000 });
    expect(DEFAULT_CALENDAR_SEARCH_WINDOW).toBe(366 * 86_400_000);
  });

  it("says there is no raw slot when the cadence has none", async () => {
    expect(
      await nextDueSlot(
        { slots: steppedBy(() => undefined), policy: ScheduleCalendarPolicy.Skip },
        0,
      ),
    ).toEqual({ none: "no-raw-slot" });
  });

  it("asks the calendar a few times however many slots a closure holds (Q9), with either policy", async () => {
    // closed until 100,000: 10,000 slots of the interval, or 9,999 and a deferral when the opening falls between two
    const run = async (policy: ScheduleCalendarPolicy, opensAt: number) => {
      const asked: number[] = [];
      const answer = await nextDueSlot(
        {
          slots: steppedBy((after) => Math.floor(after / 10) * 10 + 10),
          policy,
          calendar: probesOf({
            nextWorkingAt: (at) => {
              asked.push(at);
              return Promise.resolve(Math.max(at, opensAt));
            },
          }),
        },
        0,
      );
      return { answer, asked };
    };

    expect(await run(ScheduleCalendarPolicy.Skip, 100_000)).toEqual({
      answer: { slotAt: 100_000, dueAt: 100_000, skippedNonWorking: 9_999, coalesced: 0 },
      asked: [10, 100_000],
    });
    expect(await run(ScheduleCalendarPolicy.NextWorkingInstant, 100_000)).toEqual({
      answer: { slotAt: 100_000, dueAt: 100_000, skippedNonWorking: 0, coalesced: 9_999 },
      asked: [10, 100_000],
    });
    expect(await run(ScheduleCalendarPolicy.NextWorkingInstant, 100_004)).toEqual({
      answer: { slotAt: 100_000, dueAt: 100_004, skippedNonWorking: 0, coalesced: 9_999 },
      asked: [10, 100_000],
    });
  });

  it("does not defer a slot past the window: a calendar that opens later leaves the schedule dormant", async () => {
    const run = (opensAt: number) =>
      nextDueSlot(
        {
          slots: steppedBy((after) => (after < 100 ? 100 : undefined)),
          policy: ScheduleCalendarPolicy.NextWorkingInstant,
          calendar: probesOf(probeOf([opensAt, 1_000_000])),
          calendarSearchWindow: 50,
        },
        0,
      );

    expect(await run(150)).toEqual({ slotAt: 100, dueAt: 150, skippedNonWorking: 0, coalesced: 0 });
    expect(await run(151)).toEqual({ none: "no-slot-within-window", checkedUntil: 150 });
  });

  it("is not dormant for a cron whose first slot is years off (Q13: the window starts at that slot)", async () => {
    // 10:00 on a leap day: the first one after 2026-03 is Tuesday 2028-02-29, two years past `after`
    expect(
      await due(
        "0 10 29 2 *",
        "Europe/Berlin",
        ScheduleCalendarPolicy.Skip,
        "2026-03-01T00:00:00.000Z",
      ),
    ).toEqual({
      slotAt: "2028-02-29T09:00:00.000Z",
      dueAt: "2028-02-29T09:00:00.000Z",
      skippedNonWorking: 0,
      coalesced: 0,
    });
  });
});
