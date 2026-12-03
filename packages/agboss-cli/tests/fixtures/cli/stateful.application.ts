// `agboss check` fixture (#1460): an application whose service keeps state — a counter in a field, a
// set of ids in the module — and whose helper module keeps one too. Imports the framework as a project does.
import { Application, Injectable } from "@agboss/core";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { remember } from "./stateful-helper.js";
import { StepsBelowWorkflow } from "./steps-below.workflow.js";

export { StepsBelowWorkflow };

const seen = new Set<string>();

/** A service that counts calls and remembers ids: another instance would not have either. */
@Injectable()
export class Tally {
  private calls = 0;

  next(id: string): number {
    seen.add(id);
    remember(id);
    return ++this.calls;
  }
}

@Application({
  modelProvider: TestModelProvider,
  name: "stateful-application",
  version: "1.0.0",
  workflows: [StepsBelowWorkflow],
  services: [Tally],
  budgets: TEST_BUDGETS,
})
export class StatefulApplication {}
