import { Application, DatabaseStorage } from "../../../../../agboss/src/index.js";
import { defineStorageDriver, StorageRole } from "../../../../../agboss/src/stores/index.js";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { hours, seconds } from "../../../../../agboss/src/units/index.js";
import { TestWorkflow } from "../../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

@DatabaseStorage({
  driver: defineStorageDriver({
    role: StorageRole.Database,
    backend: "fixture-sql",
    describes: "fixture-sql (schema public)",
    settings: { kind: "fixture-sql", poolSize: 8 },
    providers: [],
  }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class SharedDatabaseStorage {}

/** #1617: an application on a database its instances share, quick enough to stop for Cloud Run when its drain is 3 s. */
@Application({
  name: "shared-application",
  version: "1.4.0",
  modelProvider: TestModelProvider,
  workflows: [TestWorkflow],
  budgets: TEST_BUDGETS,
  storage: SharedDatabaseStorage,
  executionLimits: { shutdownTimeout: seconds(5) },
})
export class SharedApplication {}
