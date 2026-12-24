import type { JudgeLevels } from "./judge-model.js";
import type { ApplicationBudgets } from "../budgets/execution-budgets.js";
import type { RegistryGateway } from "../llm/registry.js";
import type { ModelPricing } from "../models/model-pricing.js";
import type { TurnRecords } from "../turns/index.js";

export interface EvalDeps {
  readonly turns: TurnRecords;
  /**
   * The application's budgets (#261): the judge's calls count in its application budgets, and
   * scoring stops once one is exhausted by its last known limit; absent = not limited.
   */
  readonly budgets?: ApplicationBudgets | undefined;
  /**
   * The application's models (#396 PR 2): an eval suite's model judge that no agent lists is bound
   * through it when its run needs it; absent outside an application.
   */
  readonly gateway?: RegistryGateway;
  /**
   * The application's model pricing (#1585): an eval judge's model is priced by its provider's table
   * like an agent's; absent outside an application (the settings as they are).
   */
  readonly pricing?: ModelPricing;
  /** Where a judge only a suite names finds its model: the application's provider, the profile's model names; absent outside an application. */
  readonly judgeLevels?: JudgeLevels | undefined;
}
