// `agboss eval run --all` fixture (#864): the framework's evals desk under an application of its own
// (its suites are the ones in eval-suites/ next to this file, both passing).
import { Application } from "../../../../../agboss/src/index.js";
import {
  LookupWorkflow,
  ScriptedModelProvider,
} from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

@Application({
  name: "eval-all-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class EvalAllApplication {}
