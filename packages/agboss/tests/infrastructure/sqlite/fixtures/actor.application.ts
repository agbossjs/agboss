import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { Checkout } from "../../../app/fixtures/run-context.workflow.js";
import { sqliteTestStorage } from "./sqlite-test-storage.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";

/** The checkout on SQLite with a key to anonymise an actor under (`AGBOSS_SQLITE_TEST_ANONYMISATION`, #1471). */
@Application({
  name: "sqlite-actor-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ anonymisation: "AGBOSS_SQLITE_TEST_ANONYMISATION" }),
  workflows: [Checkout],
  budgets: TEST_BUDGETS,
})
export class SqliteActorApplication {}
