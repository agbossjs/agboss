import type { WorkflowServices, AssembledWorkflow } from "../workflow.js";
import { lazyBudgetsOf } from "./app-deps-parts.js";
import type { WorkflowDepsParts } from "./app-deps.js";
import { componentsAtStart } from "./start-components.js";

/** The workflow's components at start, and the budgets the application's container makes lazily. */
export async function componentsAndBudgetsOf(
  bundle: AssembledWorkflow,
  services: WorkflowServices,
  parts: WorkflowDepsParts,
): Promise<{
  readonly components: ReturnType<typeof componentsAtStart>;
  readonly budgets: Awaited<ReturnType<typeof lazyBudgetsOf>>;
}> {
  const components = componentsAtStart(bundle, services);
  const budgets = await lazyBudgetsOf(parts.budgets, components.container, parts.infrastructure);
  return { components, budgets };
}
