import {
  Application,
  DatabaseStorage,
  SqliteDriver,
  secret,
} from "../../../../agboss/src/index.js";
import { days } from "../../../../agboss/src/units/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { MaskEmailPiiPolicy } from "./keyless-pii.application.js";

@DatabaseStorage({
  name: "keyed-database-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: days(1),
  ledgerEntriesTtl: days(1),
  piiSecret: secret("KEYED_PII_KEY"),
})
class KeyedStorage {}

/** `agboss doctor` fixture (#1774): the policy of `keyless-pii.application.ts` in an application with a PII secret. */
@Application({
  modelProvider: TestModelProvider,
  name: "keyed-pii-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  storage: KeyedStorage,
  piiPolicies: [MaskEmailPiiPolicy],
  budgets: TEST_BUDGETS,
})
export class KeyedPiiApplication {}

export { TestWorkflow };
