// `agboss gate run`'s eval stage fixture (#1464): an application that passes the language and has no eval suite.
import { Application } from "../../../../../agboss/src/index.js";
import {
  LookupWorkflow,
  ScriptedModelProvider,
} from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

export { LookupWorkflow };

@Application({
  name: "gate-eval-empty-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class GateEvalEmptyApplication {}
