// `agboss gate run`'s eval stage fixture (#1464, #864): the scripted lookup desk of `eval-all`, its workflow exported so the
// language and the types stages pass, and the two suites of `eval-suites/` next to it (both passing).
import { Application } from "../../../../../agboss/src/index.js";
import {
  LookupWorkflow,
  ScriptedModelProvider,
} from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

export { LookupWorkflow };

@Application({
  name: "gate-eval-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class GateEvalApplication {}
