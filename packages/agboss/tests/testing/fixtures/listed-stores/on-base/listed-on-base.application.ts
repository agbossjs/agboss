import { Application } from "../../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../../../flow/fixtures/budgets.js";
import { ProductionStorage } from "../stores.js";
import { StampWorkflow } from "../workflow.js";

/** #1625: `config/base.config.ts` names a storage: every environment's default, not a choice of the test's. */
@Application({
  name: "listed-on-base-application",
  version: "1.0.0",
  workflows: [StampWorkflow],
  budgets: TEST_BUDGETS,
  storage: ProductionStorage,
})
export class ListedOnBaseApplication {}
