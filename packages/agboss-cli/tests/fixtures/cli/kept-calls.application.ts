import {
  Application,
  SqliteExecutionHistoryRepository,
  SqliteOutboundCallRepository,
} from "@agboss/core";
import { TestModelProvider } from "@agboss/core/testing";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
} from "../../../../agboss/tests/flow/fixtures/eval-desk.fixture.js";
import { sqliteTestStorage } from "../../../../agboss/tests/infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** #1843: the refunds desk whose outbound calls stay in the file (`AGBOSS_SQLITE_TEST_PATH`) from one command to the next. */
@Application({
  name: "kept-calls-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({
    only: [SqliteExecutionHistoryRepository, SqliteOutboundCallRepository],
  }),
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  budgets: TEST_BUDGETS,
})
export class KeptCallsApplication {}
