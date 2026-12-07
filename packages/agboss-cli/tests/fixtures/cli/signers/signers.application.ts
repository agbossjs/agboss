// `agboss signers` and `eval approve` fixture (#1467): the framework's evals desk under an application of its own, with a suite
// of one node whose source the gate digests (a suite imports the framework as `@agboss/core/eval`, as a project's does).
import { Application } from "../../../../../agboss/src/index.js";
import {
  LookupWorkflow,
  ScriptedModelProvider,
} from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

@Application({
  name: "signers-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class SignersApplication {}
