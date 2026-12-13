import { createProviderGateway } from "../llm/gateway.js";
import { directoryOf, modelPricingOf } from "../models/workflow-models.js";
import type { ModelProviderType } from "../models/model-provider.decorator.js";
import { embeddingServicesOf, type EmbeddingService } from "./embeddings.js";

/**
 * The `Embeddings` of `agboss rag index` (#1519, internal: the CLI's): the application's embeddings providers
 * over their own connections — the keys read from `env`, each request under its provider's retry policy — so a
 * source's index build embeds its changed chunks and its report counts what they cost. No execution runs there,
 * so no budget is checked.
 */
export function indexEmbeddingServicesOf(
  providers: readonly ModelProviderType[],
  env: NodeJS.ProcessEnv,
): { readonly embed?: EmbeddingService } {
  const directory = directoryOf(providers);
  // only the embeddings providers are connected: a chat provider's key is not needed to build an index
  const embedding = directory.providers.filter((provider) => provider.handler?.embed !== undefined);
  if (embedding.length === 0) return {};
  const gateway = createProviderGateway(directory, { env, connectAtStart: embedding });
  return embeddingServicesOf(providers, gateway, modelPricingOf(directory));
}
