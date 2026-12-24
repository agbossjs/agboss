import { Application } from "../../../src/application/application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { Checkout } from "./run-context.workflow.js";

/** The checkout on SQLite, keeping its execution history: every store an execution writes to, in the test's one file. */
@Application({
  name: "kept-sqlite-checkout-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [Checkout],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class KeptSqliteCheckoutApplication {}
