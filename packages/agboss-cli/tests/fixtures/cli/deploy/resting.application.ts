import { Application, DatabaseStorage } from "../../../../../agboss/src/index.js";
import { defineStorageDriver, StorageRole } from "../../../../../agboss/src/stores/index.js";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { hours } from "../../../../../agboss/src/units/index.js";
import { TestWorkflow } from "../../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

@DatabaseStorage({
  driver: defineStorageDriver({
    role: StorageRole.Database,
    backend: "postgres",
    describes: "postgres (schema app)",
    settings: { kind: "postgres", schema: "app" },
    providers: [],
    kedaWakeQuery: ({ schema }) => ({
      scaler: "postgresql",
      query: `SELECT count(*) FROM "${String(schema)}".agboss_execution_records`,
    }),
  }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class RestingDatabaseStorage {}

/** #786: an application that may rest at zero, on a database whose driver has a KEDA wake query. */
@Application({
  name: "resting-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [TestWorkflow],
  budgets: TEST_BUDGETS,
  storage: RestingDatabaseStorage,
  deployment: { scaleToZero: true },
  executionLimits: { maxConcurrentSteps: 6 },
})
export class RestingApplication {}
