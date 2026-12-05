/** An approved email on an unsealed SQLite file (#1458): a test damages its checkpoint the way a deployment would. */
import { Application } from "../../src/application/application.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { ChatAppChannel } from "../channels/approval.workflow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { MailWorkflow } from "./tokens.fixture.js";
import { ContactPiiPolicy } from "./pii.fixture.js";

@Application({
  name: "held-input-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [MailWorkflow],
  piiPolicies: [ContactPiiPolicy],
  channels: [ChatAppChannel],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class HeldInputApplication {}
