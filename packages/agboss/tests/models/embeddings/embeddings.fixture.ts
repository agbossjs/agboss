import { secret } from "../../../src/environments/secret.js";
import { createProviderGateway, type DecidingGateway } from "../../../src/llm/gateway.js";
import { ModelFailure, ModelProvider, RetryPolicy } from "../../../src/models/index.js";
import {
  GeminiEmbeddingsDriver,
  OpenAiCompatibleEmbeddingsDriver,
  VertexGeminiEmbeddingsDriver,
} from "../../../src/models/embeddings/embeddings-drivers.js";
import { ModelCost } from "../../../src/models/cost.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelPricingOf } from "../../../src/models/workflow-models.js";
import type { ModelProviderType } from "../../../src/models/model-provider.decorator.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import type { Clock } from "../../../src/infrastructure/clock.js";
import { embeddingServiceOf, type EmbeddingService } from "../../../src/components/embeddings.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import type { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { seconds, usd } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import { TOKEN_URL, json, serviceAccountJson } from "../gemini/gemini.fixture.js";

export { json, scripted, token, TOKEN_URL, present } from "../gemini/gemini.fixture.js";

/** The price tables of the embeddings providers: input only, an embedding has no output. */
export const OPENAI_PRICES = {
  "text-embedding-3-small": { inputPerMillion: usd(0.02), outputPerMillion: usd(0) },
};
const GEMINI_PRICES = {
  "gemini-embedding-001": { inputPerMillion: usd(0.15), outputPerMillion: usd(0) },
  "text-embedding-005": { inputPerMillion: usd(0.025), outputPerMillion: usd(0) },
};

@ModelProvider({
  name: "openai-embeddings-provider",
  description: "OpenAI's embeddings",
  driver: OpenAiCompatibleEmbeddingsDriver({
    baseUrl: "https://embeddings.test/v1",
    apiKey: secret("EMBEDDINGS_API_KEY"),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(OPENAI_PRICES),
})
export class OpenAiEmbeddingsProvider {}

@ModelProvider({
  name: "retrying-embeddings-provider",
  description: "OpenAI's embeddings, retried",
  driver: OpenAiCompatibleEmbeddingsDriver({
    baseUrl: "https://embeddings.test/v1",
    apiKey: secret("EMBEDDINGS_API_KEY"),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(OPENAI_PRICES),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3,
    initialDelay: seconds(1),
    maxDelay: seconds(2),
    jitter: false,
    retryOn: [ModelFailure.RateLimited, ModelFailure.ServerError],
  }),
})
export class RetryingEmbeddingsProvider {}

@ModelProvider({
  name: "ollama-embeddings-provider",
  description: "A local Ollama: no key, no price",
  driver: OpenAiCompatibleEmbeddingsDriver({
    baseUrl: "http://localhost:11434/v1",
    knownModels: ["nomic-embed-text"],
    maxBatchSize: 2,
  }),
  timeout: seconds(30),
})
export class OllamaEmbeddingsProvider {}

@ModelProvider({
  name: "gemini-embeddings-provider",
  description: "Gemini's embeddings on AI Studio",
  driver: GeminiEmbeddingsDriver({ apiKey: secret("GEMINI_API_KEY") }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(GEMINI_PRICES),
})
export class GeminiEmbeddingsProvider {}

@ModelProvider({
  name: "vertex-embeddings-provider",
  description: "Google's embeddings on Vertex AI",
  driver: VertexGeminiEmbeddingsDriver({
    project: "test-project",
    location: "us-central1",
    credentials: secret("VERTEX_CREDENTIALS"),
    tokenUrl: TOKEN_URL,
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(GEMINI_PRICES),
})
export class VertexEmbeddingsProvider {}

@ModelProvider({
  name: "unpriced-table-provider",
  description: "A table that prices another model only",
  driver: OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://embeddings.test/v1" }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices({
    "other-model": { inputPerMillion: usd(1), outputPerMillion: usd(0) },
  }),
})
export class PartialTableProvider {}

@ModelProvider({
  name: "from-response-embeddings-provider",
  description: "Priced from its answers, which carry no cost",
  driver: OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://embeddings.test/v1" }),
  timeout: seconds(30),
  cost: ModelCost.fromResponse(),
})
export class FromResponseProvider {}

export const ENV = {
  EMBEDDINGS_API_KEY: "sk-embeddings-secret-123",
  GEMINI_API_KEY: "gemini-key-456",
  VERTEX_CREDENTIALS: serviceAccountJson(),
};

/** A provider gateway over `providers`, its fetch scripted. */
export function gatewayOver(
  providers: readonly ModelProviderType[],
  send: ProviderFetch,
  clock?: Clock,
): DecidingGateway {
  return createProviderGateway(ModelProviderDirectory.of(providers), {
    env: ENV,
    calls: instanceCalls(clock),
    send,
    ...(clock === undefined ? {} : { clock }),
  });
}

/** The application's `EmbeddingService` over `providers` and a scripted fetch. */
export function serviceOver(
  providers: readonly ModelProviderType[],
  send: ProviderFetch,
  clock?: Clock,
): EmbeddingService {
  const service = embeddingServiceOf(
    providers,
    gatewayOver(providers, send, clock),
    modelPricingOf(ModelProviderDirectory.of(providers)),
  );
  if (service === undefined) throw new Error("the gateway embeds");
  return service;
}

/** An OpenAI `/embeddings` answer: one vector per entry, its usage. */
export const openAiAnswer = (
  vectors: readonly (readonly number[])[],
  promptTokens: number,
  extra: Record<string, unknown> = {},
): Response =>
  json({
    object: "list",
    data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
    model: "text-embedding-3-small",
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    ...extra,
  });

/** What a frame of a step took: its usage, in the order reported. */
export interface FrameRun<T> {
  readonly value: T;
  readonly usage: UsageRecord[];
}

/** `work` in a step's frame that reports its usage, and checks a spend before it is made when `breachIf` is given. */
export async function inStepFrame<T>(
  work: () => Promise<T>,
  options: {
    readonly breachIf?: (extra: { usd: number; tokens: number }) => LimitError.Budget | undefined;
    readonly signal?: AbortSignal;
    /** Where each record also goes (a budget meter's tally). */
    readonly report?: (record: UsageRecord) => void;
  } = {},
): Promise<FrameRun<T>> {
  const usage: UsageRecord[] = [];
  const spec = {
    execution: { tenant: {}, signal: options.signal ?? new AbortController().signal },
    step: {},
    services: {
      reportUsage: (record: UsageRecord) => {
        usage.push(record);
        options.report?.(record);
      },
      ...(options.breachIf === undefined ? {} : { breachIf: options.breachIf }),
    },
  } as never;
  const value = await runInFrame(spec, work);
  return { value, usage };
}
