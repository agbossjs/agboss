import { Application } from "../../src/application/application.js";
import { days, hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { MortalSqliteExecutionLeaseRepository } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { RecoveryLog, RecoveryWorkflow } from "../infrastructure/fixtures/recovery.workflow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

/**
 * #1613 AC1 — the recovery fixture on one SQLite file, every instance recording the executions' streams there: a pod
 * that drains on SIGTERM and the instance that finishes its work write one stream, read from a third.
 */
@Application({
  name: "sqlite-drain-stream-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({
    replace: [MortalSqliteExecutionLeaseRepository],
  }),
  workflows: [RecoveryWorkflow],
  observers: [RecoveryLog],
  budgets: TEST_BUDGETS,
  retention: { executionStream: hours(1), runTtl: days(7) },
})
export class SqliteDrainStreamApplication {}
