import type { ApplicationBudgets } from "../budgets/execution-budgets.js";
import type { RouterEngine } from "../routers/index.js";
import type { RegistryGateway } from "../llm/registry.js";
import type { TurnRecords } from "../turns/index.js";

export interface EvalDeps {
  readonly turns: TurnRecords;
  /** A two-option router (adequate / inadequate); Jev by default. */
  readonly judge: RouterEngine;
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
}
