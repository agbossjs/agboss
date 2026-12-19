import { SqliteExecutionStreamRepository } from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { hours } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
} from "../../../flow/fixtures/eval-desk.fixture.js";
import { sqliteTestStorage } from "./sqlite-test-storage.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";

/**
 * #1613 — the refunds desk recording its executions' streams on the SQLite file (`AGBOSS_SQLITE_TEST_PATH`): what
 * `agboss executions watch` and the live inspector read.
 */
@Application({
  name: "sqlite-stream-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ only: [SqliteExecutionStreamRepository] }),
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  budgets: TEST_BUDGETS,
  retention: { executionStream: hours(1), runTtl: hours(1) },
})
export class SqliteStreamApplication {}
