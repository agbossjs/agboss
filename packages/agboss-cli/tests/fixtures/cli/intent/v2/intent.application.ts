// #1449 fixture: the framework's evals desk under an application of its own; its suite (eval-suites/) is the same
// suite of two versions — the cases of `v2` expect another order — so the ledger sees a rewrite of what is right.
import { Application } from "../../../../../../agboss/src/index.js";
import {
  LookupWorkflow,
  ScriptedModelProvider,
} from "../../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../../agboss/tests/flow/fixtures/budgets.js";

@Application({
  name: "intent-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class IntentApplication {}
