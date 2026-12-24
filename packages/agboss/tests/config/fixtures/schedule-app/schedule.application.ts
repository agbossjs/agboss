import { Application } from "../../../../src/application/application.js";
import { Schedule } from "../../../../src/index.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { DigestWorkflow, TickStart } from "../../../schedules/fixtures/digest.js";

@Schedule({
  name: "nightly-schedule",
  cron: "0 3 * * *",
  timeZone: "Europe/Berlin",
  start: TickStart,
})
export class NightlySchedule {}

/** One schedule under profiles (#1615): what the `schedules` shelf changes of it. */
@Application({
  name: "schedule-shelves-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [DigestWorkflow],
  budgets: TEST_BUDGETS,
  schedules: [NightlySchedule],
})
export class ScheduleShelvesApplication {}
