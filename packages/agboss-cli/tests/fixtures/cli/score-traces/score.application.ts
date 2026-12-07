import { Application } from "../../../../../agboss/src/application/application.js";
import { SqliteExecutionHistoryRepository } from "../../../../../agboss/src/index.js";
import { hours } from "../../../../../agboss/src/units/index.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
} from "../../../../../agboss/tests/flow/fixtures/eval-desk.fixture.js";
import { sqliteTestStorage } from "../../../../../agboss/tests/infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";

/**
 * #865 — the refunds desk keeping its root executions' history on the SQLite file
 * (`AGBOSS_SQLITE_TEST_PATH`), with the suites `agboss eval score-traces` scores them against.
 */
@Application({
  name: "score-traces-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ only: [SqliteExecutionHistoryRepository] }),
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class ScoreTracesApplication {}
