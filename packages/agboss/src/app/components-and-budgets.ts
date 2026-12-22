import type { WorkflowServices, AssembledWorkflow } from "../workflow.js";
import { lazyBudgetsOf } from "./app-deps-parts.js";
import type { WorkflowDepsParts } from "./app-deps.js";
import { componentsAtStart } from "./start-components.js";

/**
 * The workflow's components at start (with the feature sets it declares, #1703: part of its prompt version), and the
 * budgets the application's container makes lazily.
 */
export async function componentsAndBudgetsOf(
  bundle: AssembledWorkflow,
  services: WorkflowServices,
  parts: WorkflowDepsParts,
): Promise<{
  readonly components: ReturnType<typeof componentsAtStart> &
    Pick<AssembledWorkflow, "featureSets">;
  readonly budgets: Awaited<ReturnType<typeof lazyBudgetsOf>>;
}> {
  const started = componentsAtStart(bundle, services);
  const budgets = await lazyBudgetsOf(parts.budgets, started.container, parts.infrastructure);
  const featureSets = bundle.featureSets === undefined ? {} : { featureSets: bundle.featureSets };
  return { components: { ...started, ...featureSets }, budgets };
}
