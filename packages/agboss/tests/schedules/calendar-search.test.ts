/**
 * #1615, the search of a schedule for a slot its calendar leaves open: a calendar that closes every slot by itself is asked
 * a bounded number of times per evaluation, the next one goes on from the position kept, the event loop runs meanwhile, and
 * the search ends at its window, or at once when the calendar answers an instant in the past.
 */
import { describe, expect, it } from "vitest";
import { Weekday, WorkingWeek } from "../../src/index.js";
import {
  calendarProbeOf,
  CalendarProbes,
  type CalendarProbe,
} from "../../src/schedules/calendar-probes.js";
import { isCronProblem, parseCron } from "../../src/schedules/cron-parser.js";
import { cronSlots } from "../../src/schedules/cron-slots.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import {
  isUnfinished,
  nextDueSlot,
  type CalendarSearch,
  type NextDueOptions,
  type NextSlot,
} from "../../src/schedules/schedule-calendar.js";
import {
  DEFAULT_MAX_CALENDAR_PROBES,
  ScheduleCalendarPolicy,
} from "../../src/schedules/schedule-policies.js";

const MINUTE = 60_000;
const DAY = 86_400_000;
const POLICIES = [ScheduleCalendarPolicy.Skip, ScheduleCalendarPolicy.NextWorkingInstant];

/** Open but for the first half minute of every minute before `opensAt`: each slot is closed by itself. */
const closedOnSlots = (opensAt: number): CalendarProbe => ({
  nextWorkingAt: (at) =>
    Promise.resolve(at < opensAt && at % MINUTE < 30_000 ? at - (at % MINUTE) + 30_000 : at),
});

/** The evaluations of one search, each with its own probes, until it ends. */
async function searched(
  options: Omit<NextDueOptions, "calendar">,
  probe: CalendarProbe,
  max?: number,
): Promise<{
  readonly end: NextSlot;
  readonly positions: CalendarSearch[];
  readonly left: number;
}> {
  const positions: CalendarSearch[] = [];
  let left = 0;
  for (let from: number | CalendarSearch = 0; ;) {
    const end = await nextDueSlot({ ...options, calendar: new CalendarProbes(probe, max) }, from);
    if (!isUnfinished(end)) return { end, positions, left };
    positions.push(end.search);
    left += end.skippedNonWorking + end.coalesced;
    from = end.search;
  }
}

describe("#1615 a calendar that closes every slot by itself", () => {
  const skip = { slots: everySlots(MINUTE), policy: ScheduleCalendarPolicy.Skip };

  it("is asked 1,000 times by one evaluation, and the next one goes on from the slot it stopped at", async () => {
    const { end, positions, left } = await searched(skip, closedOnSlots(2_500 * MINUTE));

    const until = MINUTE + 366 * DAY;
    expect(DEFAULT_MAX_CALENDAR_PROBES).toBe(1_000);
    expect(positions).toEqual([
      { slotAt: 1_001 * MINUTE, until },
      { slotAt: 2_001 * MINUTE, until },
    ]);
    expect(left).toBe(2_000);
    expect(end).toEqual({
      slotAt: 2_500 * MINUTE,
      dueAt: 2_500 * MINUTE,
      skippedNonWorking: 499,
      coalesced: 0,
    });
  });

  it("gives the same end whatever the probes of an evaluation are, one among them", async () => {
    const window = 90 * MINUTE;
    for (const opensAt of [40 * MINUTE, 91 * MINUTE, 92 * MINUTE, DAY]) {
      const probe = closedOnSlots(opensAt);
      const options = { ...skip, calendarSearchWindow: window };
      const { end: whole } = await searched(options, probe, 1_000);
      for (const max of [1, 2, 7, 90, 91]) {
        const { end, left } = await searched(options, probe, max);
        const total =
          "slotAt" in end ? { ...end, skippedNonWorking: end.skippedNonWorking + left } : end;
        expect({ opensAt, max, end: total }).toEqual({ opensAt, max, end: whole });
      }
    }
  });

  it("ends at the end of the window, the same one however many evaluations it takes", async () => {
    const { end, positions } = await searched(
      { ...skip, calendarSearchWindow: 25 * MINUTE },
      closedOnSlots(DAY),
      10,
    );

    expect(positions.map(({ until }) => until)).toEqual([26 * MINUTE, 26 * MINUTE]);
    expect(end).toEqual({ none: "no-slot-within-window", checkedUntil: 26 * MINUTE });
  });

  it("does not stop on the probe that finds the slot", async () => {
    const { end, positions } = await searched(skip, closedOnSlots(3 * MINUTE), 3);

    expect(positions).toEqual([]);
    expect(end).toMatchObject({ slotAt: 3 * MINUTE, skippedNonWorking: 2 });
  });

  it("lets the timers run while it is asked", async () => {
    let turns = 0;
    let isOver = false;
    const turn = (): void => {
      turns += 1;
      if (!isOver) setImmediate(turn);
    };
    setImmediate(turn);
    await searched(skip, closedOnSlots(1_000 * MINUTE));
    isOver = true;

    expect(turns).toBeGreaterThanOrEqual(49);
  });
});

describe("#1615 a calendar without an answer", () => {
  it("is not searched on when it answers an instant before the slot, with either policy", async () => {
    let asked = 0;
    const back: CalendarProbe = {
      nextWorkingAt: (at) => {
        asked += 1;
        return Promise.resolve(at - 1);
      },
    };

    for (const policy of POLICIES)
      expect(
        await nextDueSlot(
          { slots: everySlots(MINUTE), policy, calendar: new CalendarProbes(back) },
          0,
        ),
      ).toEqual({ none: "calendar-goes-back", checkedUntil: MINUTE });
    expect(asked).toBe(2);
  });

  it("is a closed window when the working week has no working time ahead", async () => {
    const allClosed = WorkingWeek.of({
      timeZone: "UTC",
      days: [Weekday.Monday],
      hours: [{ from: "09:00", to: "17:00" }],
      isHoliday: () => true,
    });

    for (const policy of POLICIES)
      expect(
        await nextDueSlot(
          {
            slots: everySlots(DAY),
            policy,
            calendar: new CalendarProbes(calendarProbeOf(allClosed, "default")),
          },
          0,
        ),
      ).toEqual({ none: "no-slot-within-window", checkedUntil: 367 * DAY });
  });

  it("fails with what the calendar did: its own error, or an answer that is no instant", async () => {
    const own = calendarProbeOf(
      { addWorkingTime: () => Promise.reject(new RangeError("the holiday table is empty")) },
      "default",
    );
    await expect(own.nextWorkingAt(0)).rejects.toThrow("the holiday table is empty");
    for (const answer of [new Date(Number.NaN), "2026-01-01"])
      await expect(
        calendarProbeOf({ addWorkingTime: () => answer as Date }, "default").nextWorkingAt(0),
      ).rejects.toThrow("its working calendar answered no valid Date");
  });
});

describe("#1615 a yearly slot and the default window", () => {
  it("reaches the same date after a leap day", async () => {
    const spec = parseCron("0 10 1 3 *");
    if (isCronProblem(spec)) throw new Error(spec.problem);
    const holiday = Date.parse("2027-03-01T10:00:00.000Z");
    const calendar = new CalendarProbes({
      nextWorkingAt: (at) => Promise.resolve(at === holiday ? at + 14 * 3_600_000 : at),
    });

    expect(
      await nextDueSlot(
        { slots: cronSlots(spec, "UTC"), policy: ScheduleCalendarPolicy.Skip, calendar },
        Date.parse("2027-01-01T00:00:00.000Z"),
      ),
    ).toMatchObject({ slotAt: Date.parse("2028-03-01T10:00:00.000Z"), skippedNonWorking: 1 });
  });
});
