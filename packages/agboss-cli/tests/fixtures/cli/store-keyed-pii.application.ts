import {
  Application,
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  secret,
  SqliteDriver,
} from "../../../../agboss/src/index.js";
import type { SecretSourceProvider } from "../../../../agboss/src/environments/secret-runtime.js";
import { days, seconds } from "../../../../agboss/src/units/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { MaskEmailPiiPolicy } from "./keyless-pii.application.js";

const keys = defineEnv({ pii: secret("STORE_KEYED_PII_KEY") });

/** A secret store of the project's own: no network. */
const ownStore: SecretSourceProvider = {
  kind: "own",
  describes: "own store",
  resolve: () => Promise.resolve({ value: "a-pii-secret-of-the-store-0123456789" }),
};

@DatabaseStorage({
  name: "store-keyed-database-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: days(1),
  ledgerEntriesTtl: days(1),
  piiSecret: keys.pii,
})
class StoreKeyedStorage {}

/** `agboss doctor` fixture (#1774): the PII secret is held by a secret store (#1619), so its variable is not set. */
@Application({
  modelProvider: TestModelProvider,
  name: "store-keyed-pii-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  storage: StoreKeyedStorage,
  piiPolicies: [MaskEmailPiiPolicy],
  budgets: TEST_BUDGETS,
  secrets: [
    configureSecrets(
      keys,
      ownStore,
      { pii: { secretId: "prod/pii", version: "2026-12-01" } },
      { refreshInterval: seconds(60) },
    ),
  ],
})
export class StoreKeyedPiiApplication {}

export { TestWorkflow };
