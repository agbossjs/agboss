import {
  Application,
  DatabaseStorage,
  PiiKind,
  PiiPolicy,
  SqliteDriver,
} from "../../../../agboss/src/index.js";
import { days } from "../../../../agboss/src/units/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";

/** A `@PiiPolicy` (mask, nothing tokenizes) on a durable SQLite file with no `piiSecret` (#1401). */
@PiiPolicy({ name: "mask-email-pii-policy", description: "Masks", rules: [PiiKind.Email.mask()] })
class MaskEmailPiiPolicy {}

@DatabaseStorage({
  name: "durable-database-storage",
  driver: SqliteDriver({ path: "durable-pii.sqlite" }),
  auditLogTtl: days(1),
  ledgerEntriesTtl: days(1),
})
class DurableStorage {}

/**
 * `agboss check` fixture (#1401): a durable database and a PII policy without the key a checkpoint is
 * sealed under — `[pii.secret-required]`.
 */
@Application({
  modelProvider: TestModelProvider,
  name: "durable-pii-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  storage: DurableStorage,
  piiPolicies: [MaskEmailPiiPolicy],
  budgets: TEST_BUDGETS,
})
export class DurablePiiApplication {}

export { TestWorkflow };
