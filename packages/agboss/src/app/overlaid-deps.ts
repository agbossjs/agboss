import { declaredFeaturesGateway } from "../llm/features/declared-gateway.js";
import { createModelRegistry } from "../llm/registry.js";
import type { AssembledWorkflow, WorkflowServices } from "../workflow.js";
import type { AppDeps, BuildOptions, WorkflowDepsParts } from "./app-deps.js";
import { appModelsFor } from "./models.js";
import { flowFor, guardrailsFor } from "./parts.js";
import { chainedChildDepsOf, type ChildDepsLookup } from "./pii-chain.js";
import { startedModels } from "./started-models.js";

/** What a workflow's deps are made from that an overlay of them reads again. */
export interface OverlaySources {
  readonly options: BuildOptions;
  readonly parts: WorkflowDepsParts;
  readonly services: WorkflowServices;
  readonly lifecycle: Parameters<typeof startedModels>[3];
  /** The workflow's own deps, once they are made. */
  readonly own: () => AppDeps;
}

/** Makes a workflow's deps over again for another reading of it: `childDepsOf` finds its children's. */
export type OverlaidWith = (
  bundle: AssembledWorkflow,
  childDepsOf: ChildDepsLookup,
) => Promise<AppDeps>;

/**
 * The deps of a workflow with other prompts and models (#1621): its config, model registry, routers, guardrails and
 * gateway made of `bundle` — every setting checked against its model as at start — and all the rest the instance's own:
 * the container and its components, the MCP connections, the stores, the PII policies and their key, the observers.
 */
export const overlaidWithOf =
  ({ options, parts, services, lifecycle, own }: OverlaySources): OverlaidWith =>
  async (bundle, childDepsOf) => {
    const started = await appModelsFor(bundle, options, parts);
    const { pricing } = started;
    const gateway = declaredFeaturesGateway(started.gateway, bundle.featureSets);
    const { config } = await startedModels(bundle, started, services, lifecycle);
    const deps = own();
    return {
      ...deps,
      config,
      registry: createModelRegistry(config, gateway, pricing),
      ...flowFor(bundle, config, gateway, pricing, options.branchScheduler),
      prompts: bundle.prompts,
      modelProviders: bundle.modelProviders,
      guardrails: guardrailsFor(bundle, services, config, gateway, pricing),
      models: started.summary,
      childDepsOf: chainedChildDepsOf(childDepsOf, deps.pii),
    };
  };
