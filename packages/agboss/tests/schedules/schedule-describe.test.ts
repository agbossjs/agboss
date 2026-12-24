/**
 * #1615 AC1: what `agboss describe` says of a schedule — its declaration under the selected profile, and the next three
 * instants it fires at; a dormant one says so (Q13), a project's own calendar is never asked.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import type { Class } from "../../src/components/injection.js";
import { describeApplication, describeApplicationData } from "../../src/describe/index.js";
import {
  Schedule,
  ScheduleCalendarPolicy,
  ScheduleOverlapPolicy,
  Weekday,
  WorkingCalendar,
  WorkingWeek,
} from "../../src/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { DigestWorkflow, TickStart } from "./fixtures/digest.js";

const OFFICE = WorkingWeek.of({
  timeZone: "Europe/Berlin",
  days: [Weekday.Monday, Weekday.Tuesday, Weekday.Wednesday, Weekday.Thursday, Weekday.Friday],
  hours: [{ from: "09:00", to: "17:00" }],
  holidays: ["2026-12-25"],
});

function applicationWith(schedules: readonly Class[], providers: readonly Class[] = []): Class {
  @Application({
    name: "scheduled-application",
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [DigestWorkflow],
    budgets: TEST_BUDGETS,
    schedules,
    providers,
  })
  class ScheduledApplication {}
  return ScheduledApplication;
}

/** The lines of the `schedules` block, by default as of Thursday 24 December 2026, noon UTC. */
async function linesOf(
  application: Class,
  now = new Date("2026-12-24T12:00:00Z"),
): Promise<readonly string[]> {
  const lines = await describeApplication(application, { now });
  const from = lines.indexOf("schedules");
  if (from === -1) return [];
  const rest = lines.slice(from + 1);
  const end = rest.findIndex((line) => !line.startsWith("  "));
  return rest.slice(0, end === -1 ? undefined : end);
}

@Schedule({
  name: "morning-schedule",
  cron: "0 9 * * *",
  timeZone: "Europe/Berlin",
  start: TickStart,
  calendar: OFFICE,
})
class MorningSchedule {}

describe("#1615: describe tells the schedules", () => {
  it("the declaration and the next three firings, holidays and the weekend passed over", async () => {
    expect(await linesOf(applicationWith([MorningSchedule]))).toEqual([
      '  morning-schedule: cron "0 9 * * *" in Europe/Berlin → digest-workflow (tick-workflow-start) · calendar working-week (skip) · overlap skip · misfire fire-latest-within-grace (15 min)',
      "    next 2026-12-28T08:00:00.000Z, 2026-12-29T08:00:00.000Z, 2026-12-30T08:00:00.000Z",
    ]);
  });

  it("a deferred slot is told at the instant it runs, not at its slot", async () => {
    @Schedule({
      name: "early-schedule",
      cron: "0 6 * * *",
      timeZone: "Europe/Berlin",
      start: TickStart,
      calendar: OFFICE,
      whenNonWorking: ScheduleCalendarPolicy.NextWorkingInstant,
    })
    class EarlySchedule {}

    expect((await linesOf(applicationWith([EarlySchedule])))[1]).toBe(
      "    next 2026-12-28T08:00:00.000Z, 2026-12-29T08:00:00.000Z, 2026-12-30T08:00:00.000Z",
    );
  });

  it("a schedule its calendar never opens is dormant, and names the window", async () => {
    @Schedule({
      name: "night-schedule",
      cron: "0 3 * * *",
      timeZone: "Europe/Berlin",
      start: TickStart,
      calendar: OFFICE,
    })
    class NightSchedule {}

    expect((await linesOf(applicationWith([NightSchedule])))[1]).toBe(
      "    dormant: no slot in working time within 8784 h of its next one",
    );
  });

  it("a slot its calendar's probes did not reach is said to be looked for, never to be dormant", async () => {
    @Schedule({
      name: "minute-schedule",
      every: minutes(1),
      start: TickStart,
      calendar: OFFICE,
      maxCalendarProbes: 1,
    })
    class MinuteSchedule {}
    const app = applicationWith([MinuteSchedule]);
    const [, times] = await linesOf(app, new Date("2026-12-26T12:00:00Z"));

    expect(times).toBe(
      "    no slot in working time found in 1 probes of its calendar: the search goes on as it runs",
    );
  });

  it("a disabled schedule never fires, and a project's own calendar is not asked", async () => {
    let asked = 0;
    @WorkingCalendar({ name: "holiday-table" })
    class HolidayTable {
      addWorkingTime(): Date {
        asked += 1;
        return new Date();
      }
    }
    @Schedule({
      name: "table-schedule",
      every: minutes(30),
      start: TickStart,
      calendar: HolidayTable,
      overlapPolicy: ScheduleOverlapPolicy.BufferOne,
    })
    class TableSchedule {}
    @Schedule({ name: "off-schedule", every: minutes(30), start: TickStart, enabled: false })
    class OffSchedule {}

    const lines = await linesOf(applicationWith([TableSchedule, OffSchedule], [HolidayTable]));

    expect(lines[1]).toBe(
      "    next 2026-12-24T12:30:00.000Z, 2026-12-24T13:00:00.000Z, 2026-12-24T13:30:00.000Z — before its calendar, which is asked when a slot comes due",
    );
    expect(lines[3]).toBe("    disabled: never fires");
    expect(asked).toBe(0);
  });

  it("the data holds the declaration and no instant; an application without schedules says nothing", async () => {
    const { application } = await describeApplicationData(applicationWith([MorningSchedule]));
    const none = await describeApplicationData(applicationWith([]));

    expect(application.schedules).toEqual([
      {
        name: "morning-schedule",
        workflow: "digest-workflow",
        start: "tick-workflow-start",
        cadence: 'cron "0 9 * * *" in Europe/Berlin',
        calendar: { name: "working-week", whenNonWorking: "skip" },
        overlapPolicy: "skip",
        misfirePolicy: "fire-latest-within-grace",
        misfireGrace: minutes(15),
        enabled: true,
      },
    ]);
    expect(none.application).not.toHaveProperty("schedules");
    expect(await linesOf(applicationWith([]))).toEqual([]);
  });

  it("the container creates a listed schedule with its deps", async () => {
    const assembled = await applicationOf(applicationWith([MorningSchedule]));

    expect(assembled.modules.flatMap((module) => module.providers)).toContain(MorningSchedule);
  });
});
