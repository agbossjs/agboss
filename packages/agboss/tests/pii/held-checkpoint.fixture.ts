/** An approved email on SQLite with a PII key (#1401, #1458): its checkpoints are sealed, and a lost key holds the tree. */
import { Application } from "../../src/application/application.js";
import { hours } from "../../src/units/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { ChatAppChannel } from "../channels/approval.workflow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { ContactPiiPolicy } from "./pii.fixture.js";
import { DeskExecutionContext, DeskObserver } from "./tool-answer-known-values.fixture.js";
import { MailWorkflow } from "./tokens.fixture.js";

/** The variables of the application's PII key and the key it rotates from. */
export const HOLD_KEY = "HELD_CHECKPOINT_PII_SECRET";
export const HOLD_PREVIOUS_KEY = "HELD_CHECKPOINT_PII_PREVIOUS";

@Application({
  name: "held-mail-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({
    keyed: false,
    pii: { secret: HOLD_KEY, previous: HOLD_PREVIOUS_KEY },
  }),
  workflows: [MailWorkflow],
  piiPolicies: [ContactPiiPolicy],
  channels: [ChatAppChannel],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class HeldMailApplication {}

/** The same for executions that hold a sensitive value in their context. */
@Application({
  name: "held-mail-for-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({
    keyed: false,
    pii: { secret: HOLD_KEY, previous: HOLD_PREVIOUS_KEY },
  }),
  workflows: [MailWorkflow],
  executionContext: DeskExecutionContext,
  observers: [DeskObserver],
  piiPolicies: [ContactPiiPolicy],
  channels: [ChatAppChannel],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class HeldMailForCustomerApplication {}
