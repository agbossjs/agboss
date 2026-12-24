import {
  Application,
  DatabaseStorage,
  PiiKind,
  PiiPolicy,
  SqliteDriver,
  secret,
} from "../../../../agboss/src/index.js";
import { days } from "../../../../agboss/src/units/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";

@PiiPolicy({ name: "mask-email-pii-policy", description: "Masks", rules: [PiiKind.Email.mask()] })
export class MaskEmailPiiPolicy {}

@PiiPolicy({
  name: "own-key-pii-policy",
  description: "Masks, with a secret of its own",
  rules: [PiiKind.Iban.mask()],
  secret: secret("KEYLESS_POLICY_KEY"),
})
class OwnKeyPiiPolicy {}

@DatabaseStorage({
  name: "keyless-database-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: days(1),
  ledgerEntriesTtl: days(1),
})
class KeylessStorage {}

/** `agboss doctor` fixture (#1774): a policy with no secret of its own, one with, and an application with none. */
@Application({
  modelProvider: TestModelProvider,
  name: "keyless-pii-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  storage: KeylessStorage,
  piiPolicies: [MaskEmailPiiPolicy, OwnKeyPiiPolicy],
  budgets: TEST_BUDGETS,
})
export class KeylessPiiApplication {}

export { TestWorkflow };
