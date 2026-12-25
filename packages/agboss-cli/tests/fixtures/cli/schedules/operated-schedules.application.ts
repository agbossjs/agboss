import { Application, PiiKind, PiiPolicy, Schedule } from "@agboss/core";
import { TestModelProvider } from "@agboss/core/testing";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../../../../../agboss/tests/infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import {
  SlotStart,
  SlotWorkflow,
} from "../../../../../agboss/tests/schedules/fixtures/firing.application.js";

/** #1615: an application whose schedules an operator lists, pauses, resumes and triggers from the command line; no slot of them comes due in a test. */

@PiiPolicy({
  name: "reason-email-pii-policy",
  description: "Hides e-mail addresses",
  rules: [PiiKind.Email.mask()],
})
class ReasonEmailPiiPolicy {}

@Schedule({ name: "june-schedule", cron: "0 3 15 6 *", timeZone: "UTC", start: SlotStart })
class JuneSchedule {}

@Schedule({
  ...{ name: "off-schedule", cron: "0 3 15 6 *", timeZone: "UTC", start: SlotStart },
  enabled: false,
})
class OffSchedule {}

@Application({
  name: "operated-schedules-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ pii: { secret: "OPERATED_SCHEDULES_PII_SECRET" } }),
  workflows: [SlotWorkflow],
  schedules: [JuneSchedule, OffSchedule],
  piiPolicies: [ReasonEmailPiiPolicy],
  budgets: TEST_BUDGETS,
})
export class OperatedSchedulesApplication {}
