import {
  Application,
  Schedule,
  ScheduleCalendarPolicy,
  ScheduleOverlapPolicy,
  Weekday,
  WorkingWeek,
} from "../../../../../agboss/src/index.js";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import {
  DigestWorkflow,
  TickStart,
} from "../../../../../agboss/tests/schedules/fixtures/digest.js";

const OFFICE_WEEK = WorkingWeek.of({
  timeZone: "Europe/Berlin",
  days: [Weekday.Monday, Weekday.Tuesday, Weekday.Wednesday, Weekday.Thursday, Weekday.Friday],
  hours: [{ from: "08:00", to: "18:00" }],
});

/** M1 of #1615: the digest of every working morning. */
@Schedule({
  name: "morning-digest-schedule",
  cron: "0 9 * * *",
  timeZone: "Europe/Berlin",
  start: TickStart,
  calendar: OFFICE_WEEK,
  whenNonWorking: ScheduleCalendarPolicy.Skip,
  overlapPolicy: ScheduleOverlapPolicy.BufferOne,
})
export class MorningDigestSchedule {}

@Application({
  modelProvider: TestModelProvider,
  name: "schedules-fixture-application",
  version: "1.0.0",
  workflows: [DigestWorkflow],
  budgets: TEST_BUDGETS,
  schedules: [MorningDigestSchedule],
})
export class SchedulesFixtureApplication {}
