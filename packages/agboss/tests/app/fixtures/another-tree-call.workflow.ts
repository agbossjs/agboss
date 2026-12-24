import { Application } from "../../../src/application/application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { OwnTreeWorkflow } from "./own-tree-call.workflow.js";
import { Checkout } from "./run-context.workflow.js";

/** #1894: a step of a seat's booking calls the application about another execution: a booking, or a checkout that waits for an approval. */

const COMMON = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [OwnTreeWorkflow, Checkout],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
};

@Application({ name: "another-tree-application", ...COMMON })
export class AnotherTreeApplication {}

@Application({ name: "another-tree-sqlite-application", ...COMMON, storage: sqliteTestStorage() })
export class SqliteAnotherTreeApplication {}
