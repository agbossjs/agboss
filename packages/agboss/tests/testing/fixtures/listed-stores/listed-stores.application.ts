import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { ProductionObjects, ProductionStorage } from "./stores.js";
import { StampWorkflow } from "./workflow.js";

/** #1625: what a production application lists; `config/` has a profile that names a storage and one that does not. */
@Application({
  name: "listed-stores-application",
  version: "1.0.0",
  workflows: [StampWorkflow],
  budgets: TEST_BUDGETS,
  storage: { database: ProductionStorage, objects: ProductionObjects },
})
export class ListedStoresApplication {}
