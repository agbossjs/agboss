// `agboss check` fixture (#1460 AC3): the same stateful service, marked with the escape hatch, and a
// second service that keeps state without it — only the marked one is accepted.
import { AllowInProcessState, Application, Injectable } from "@agboss/core";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { remember } from "./stateful-helper.js";
import { StepsBelowWorkflow } from "./steps-below.workflow.js";

export { StepsBelowWorkflow };

const seen = new Set<string>();

/** A deliberate per-instance memo: the author says why another instance need not have it. */
@AllowInProcessState({
  reason: "a per-instance memo of a pure lookup: losing it only costs a recompute",
})
@Injectable()
export class Memo {
  static hits = 0;
  private calls = 0;

  next(id: string): number {
    Memo.hits += 1;
    seen.add(id);
    remember(id);
    return ++this.calls;
  }
}

/** No allowance: its field is still a problem. */
@Injectable()
export class Counter {
  private n = 0;

  bump(): number {
    return ++this.n;
  }
}

@Application({
  modelProvider: TestModelProvider,
  name: "stateful-allowed-application",
  version: "1.0.0",
  workflows: [StepsBelowWorkflow],
  services: [Memo, Counter],
  budgets: TEST_BUDGETS,
})
export class StatefulAllowedApplication {}
