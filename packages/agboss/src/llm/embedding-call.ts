import { ConfigError } from "../core/error-families/config-errors.js";
import { withEmbeddingSpend } from "../finops/embedding-spend.js";
import { billedSpendsOf, hearingRetries } from "../models/transport/billed-answer.js";
import type { PartialSpend } from "../models/transport/stream-partial.js";
import { estimatedIf } from "../finops/cost-source.js";
import { recordUsage, type UsageRecord } from "../finops/usage.js";
import { asDeclared, type PricedUse } from "../models/model-pricing.js";
import type { EmbeddingAnswer, ModelEmbeddingRequest } from "../models/handler.js";
import type { EmbedSpec, EmbeddingOutcome, ModelClients } from "./gateway.js";

/**
 * One batch of texts embedded through the gateway's clients (#1519), accounted like a chat call: priced by
 * the provider that serves it — its table's entry for the model, or unpriced (0 USD, tokens kept) when the
 * provider has no `cost` at all. A model its provider's table does not price, or a provider priced from its
 * answers (no embeddings API reports a cost), fails closed BEFORE the request: a call that could not be
 * accounted is never sent, so it is never paid either. A call that failed after its provider answered some of its
 * requests (one text a request) is accounted for those: their record travels with the error. An attempt that
 * was billed and made again has a record of its own.
 */
export async function embeddingOf(
  clients: ModelClients,
  spec: EmbedSpec,
): Promise<EmbeddingOutcome> {
  const { caller, model, modelProvider } = spec;
  const embed = clients.embedClient;
  if (embed === undefined)
    throw new ConfigError.ModelProvider({
      message: `${caller}: this application has no embeddings`,
    });
  const declared: PricedUse = { model, modelProvider };
  const settings = (clients.pricing ?? asDeclared)(declared);
  if (settings.price === undefined && settings.unpriced !== true)
    throw new ConfigError.ModelCost({
      model,
      message: `${caller}: embedding model ${model} has no price on ${modelProvider ?? "its provider"} — a call that cannot be accounted is not sent: price it in the provider's ModelCost.fromPrices table`,
    });
  const request: ModelEmbeddingRequest = {
    model,
    texts: spec.texts,
    ...(spec.dimensions === undefined ? {} : { dimensions: spec.dimensions }),
    ...(spec.taskType === undefined ? {} : { taskType: spec.taskType }),
    ...(spec.signal === undefined ? {} : { signal: spec.signal }),
  };
  return recordedAnswer(
    () => embed(request, modelProvider),
    (inputTokens, isEstimated) => {
      const used = { usage_metadata: { input_tokens: inputTokens, output_tokens: 0 } };
      return estimatedIf(isEstimated, recordUsage(caller, settings, used));
    },
  );
}

/** What `embed` answered, a record for each of its attempts that was billed; a failure carries the records. */
async function recordedAnswer(
  embed: () => Promise<EmbeddingAnswer>,
  recordOf: (inputTokens: number, isEstimated: boolean | undefined) => UsageRecord,
): Promise<EmbeddingOutcome> {
  const spentOf = ({ usage, isEstimated }: PartialSpend): UsageRecord =>
    recordOf(usage.inputTokens, isEstimated);
  const { answer, retried } = await hearingRetries(embed).catch((error: unknown) => {
    // the requests of the call its provider answered before it failed were billed (review 0.1.4 I-4)
    const billed = billedSpendsOf(error);
    throw billed.length === 0 ? error : withEmbeddingSpend(error, billed.map(spentOf));
  });
  return {
    vectors: answer.vectors,
    usage: recordOf(answer.inputTokens, answer.isEstimated),
    ...(retried.length === 0 ? {} : { retried: retried.map(spentOf) }),
    ...(answer.modelVersion === undefined ? {} : { modelVersion: answer.modelVersion }),
  };
}
