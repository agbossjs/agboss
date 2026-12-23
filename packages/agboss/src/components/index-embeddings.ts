import { createProviderGateway } from "../llm/gateway.js";
import { directoryOf, modelPricingOf } from "../models/workflow-models.js";
import { piiFor, type PiiParts } from "../app/pii-parts.js";
import type { ModelProviderType } from "../models/model-provider.decorator.js";
import { SilentLogger } from "../infrastructure/logger.js";
import { systemClock } from "../infrastructure/clock.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { PiiPolicySet } from "../pii/policy-set.js";
import type { AssembledWorkflow, WorkflowServices } from "../workflow.js";
import { embeddingServicesOf, type EmbeddingService } from "./embeddings.js";

/**
 * The `Embeddings` of `agboss rag index` (#1519, internal: the CLI's): the application's embeddings providers
 * over their own connections — the keys read from `env`, each request under its provider's retry policy — so a
 * source's index build embeds its changed chunks and its report counts what they cost. No execution runs there,
 * so no budget is checked. What is embedded reads through the application's own PII policies (#1713), every
 * value its kind's placeholder: the same text an agent's search embeds later masks the same way.
 */
export function indexEmbeddingServicesOf(
  providers: readonly ModelProviderType[],
  env: NodeJS.ProcessEnv,
  application?: IndexPiiSource,
): { readonly embed?: EmbeddingService } {
  const directory = directoryOf(providers);
  // only the embeddings providers are connected: a chat provider's key is not needed to build an index
  const embedding = directory.providers.filter((provider) => provider.handler?.embed !== undefined);
  if (embedding.length === 0) return {};
  const gateway = createProviderGateway(directory, { env, connectAtStart: embedding });
  const pricing = modelPricingOf(directory);
  const outside =
    application === undefined
      ? undefined
      : {
          policies: applicationPoliciesOf(application, { gateway, pricing, env }),
          isDeclared: (application.workflow.pii?.application?.length ?? 0) > 0,
        };
  return embeddingServicesOf(providers, gateway, pricing, outside);
}

/** Whose application policies an index reads through: a workflow of it and the services it is built with. */
export interface IndexPiiSource {
  readonly workflow: AssembledWorkflow;
  readonly base: Omit<WorkflowServices, "embed"> & { readonly contexts: RuntimeContexts };
}

/** The application's policies, built at the first embedding (a model detector connects only then), once. */
function applicationPoliciesOf(
  { workflow, base }: IndexPiiSource,
  models: Pick<PiiParts, "gateway" | "pricing" | "env">,
): () => PiiPolicySet | undefined {
  // Stryker disable next-line ObjectLiteral: only a model detector's warning of a kind it cannot place is logged, to nobody
  const quiet = { logger: new SilentLogger(), clock: systemClock };
  // Stryker disable next-line ObjectLiteral: with no infrastructure given the logger and the clock are these same ones
  const options = { infrastructure: quiet };
  const built: { once?: { readonly policies: PiiPolicySet | undefined } } = {};
  return () => {
    built.once ??= {
      policies: piiFor(
        workflow,
        workflow.config,
        { ...models, services: base, contexts: base.contexts },
        options,
      ).applicationPolicies,
    };
    return built.once.policies;
  };
}
