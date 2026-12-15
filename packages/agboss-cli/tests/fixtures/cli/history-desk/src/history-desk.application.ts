// `agboss generate eval-case --from-execution` fixture (#396 PR 8, #1653): the refunds desk keeping its root executions' history on
// the SQLite file (`AGBOSS_SQLITE_TEST_PATH`), under a project of its own that imports the framework as `@agboss/core`, as a project
// does — so the generator reads the classes of the project's folders, not the framework's ~1,400 sources.
import { Application, SqliteExecutionHistoryRepository } from "@agboss/core";
import { TestModelProvider } from "@agboss/core/testing";
import { hours } from "@agboss/core/units";
import { TEST_BUDGETS } from "../../../../../../agboss/tests/flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
} from "../../../../../../agboss/tests/flow/fixtures/eval-desk.fixture.js";
import { sqliteTestStorage } from "../../../../../../agboss/tests/infrastructure/sqlite/fixtures/sqlite-test-storage.js";

@Application({
  name: "history-desk-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ only: [SqliteExecutionHistoryRepository] }),
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class HistoryDeskApplication {}
