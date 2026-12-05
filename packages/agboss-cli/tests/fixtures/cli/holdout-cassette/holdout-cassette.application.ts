// `agboss holdout` and the eval stage's holdout seam fixture (#1468): the evals desk under an application of its own, with a suite
// of one node that pins a hidden set (`holdoutReference`) the tests publish to a store; the set's digest is the test's own (`holdout-set.ts`).
import { Application } from "../../../../../agboss/src/index.js";
import {
  LookupWorkflow,
  ScriptedModelProvider,
} from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

@Application({
  name: "holdout-cassette-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class HoldoutCassetteApplication {}
