// `agboss check` fixture (#1459): an application whose service holds a client and says nothing, whose
// helper module posts with `fetch`, and whose idempotent action writes outside its guard. Imports the
// framework as a project does.
import { Application, Injectable } from "@agboss/core";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { post } from "./effects-helper.js";
import { StepsBelowWorkflow } from "./steps-below.workflow.js";

export { StepsBelowWorkflow };

/** A service that posts through a helper and says nothing of what it does. */
@Injectable()
export class Notifier {
  tell(text: string): Promise<unknown> {
    return post(text);
  }
}

@Application({
  modelProvider: TestModelProvider,
  name: "effects-application",
  version: "1.0.0",
  workflows: [StepsBelowWorkflow],
  services: [Notifier],
  budgets: TEST_BUDGETS,
})
export class EffectsApplication {}
