// `agboss check` fixture (#263): a path nested past four levels — a warning, promoted by
// `language: { warnings: error }` ([flow.path-too-deep])
// the untyped builder: this package has no generated types for the framework's fixtures
import { Application, Ttl } from "../../../../agboss/src/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { onStart, toAction } from "../../../../agboss/tests/flow/fixtures/paths.js";
import { Action } from "../../../../agboss/src/flow/decorators/action.js";
import { Workflow } from "../../../../agboss/src/flow/decorators/workflow.js";
import { OfferDraftDto } from "../../../../agboss/tests/flow/fixtures/dtos.js";
import {
  DraftKitWorkflowFinish,
  EditKitAgent,
  SecondKitWorkflowStart,
} from "../../../../agboss/tests/flow/fixtures/kit.fixture.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { seconds } from "@agboss/core/units";
import { days } from "@agboss/core";

// the types import the DTO from a module the check loads
export { OfferDraftDto };

class DeliveryError extends Error {}

@Action({
  timeout: seconds(30),
  name: "deep-first-action",
  description: "Level 1",
  effect: "read-only",
})
export class DeepFirstAction {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-second-action",
  description: "Level 2",
  effect: "read-only",
})
export class DeepSecondAction {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-third-action",
  description: "Level 3",
  effect: "read-only",
})
export class DeepThirdAction {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-fourth-action",
  description: "Level 4",
  effect: "read-only",
})
export class DeepFourthAction {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-fifth-action",
  description: "Level 5",
  effect: "read-only",
})
export class DeepFifthAction {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "deep-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(SecondKitWorkflowStart)
      .toAgent(EditKitAgent)
      .onError(
        DeliveryError,
        toAction(DeepFirstAction)
          .onError(
            DeliveryError,
            toAction(DeepSecondAction)
              .onError(
                DeliveryError,
                toAction(DeepThirdAction)
                  .onError(
                    DeliveryError,
                    toAction(DeepFourthAction)
                      .onError(
                        DeliveryError,
                        toAction(DeepFifthAction)
                          .toFinish(DraftKitWorkflowFinish),
                      )
                      .toFinish(DraftKitWorkflowFinish),
                  )
                  .toFinish(DraftKitWorkflowFinish),
              )
              .toFinish(DraftKitWorkflowFinish),
          )
          .toFinish(DraftKitWorkflowFinish),
      )
      .toFinish(DraftKitWorkflowFinish),
  ],
})
export class DeepWorkflow {}

/** The application `agboss --application` loads (#268): this workflow alone. */
@Application({
  modelProvider: TestModelProvider,
  name: "deep-application",
  version: "1.0.0",
  workflows: [DeepWorkflow],
  budgets: TEST_BUDGETS,
})
export class DeepApplication {}
