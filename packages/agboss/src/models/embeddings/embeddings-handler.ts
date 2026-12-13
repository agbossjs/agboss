import type { ModelCapabilities } from "../capabilities.js";
import type {
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  EmbeddingTask,
  ProviderConnection,
  ProviderHandler,
} from "../handler.js";
import { modelIdOf } from "../gemini/gemini-capabilities.js";
import { AI_STUDIO, VERTEX, type GeminiFlavour } from "../gemini/gemini-handler.js";
import { GeminiTransport } from "../gemini/gemini-transport.js";
import { isRecord } from "../calls/event-stream.js";
import {
  answerOf,
  checkedVectors,
  embeddingsErrorOf,
  estimatedTokensOf,
  malformed,
  tokenCountOf,
  vectorOf,
} from "./embedding-wire.js";

/**
 * What speaks an embeddings driver's wire (#1519), with no SDK: an OpenAI-compatible `POST /embeddings`,
 * AI Studio's `:batchEmbedContents` and Vertex AI's `:predict` (with the service-account token source of
 * #1518). Every request goes through the provider's `fetch` — its timeout, retry policy with `Retry-After` on
 * the runtime clock, rate limit and breaker.
 */

/** The three wires. */
export type EmbeddingsFlavourName = "openai" | "ai-studio" | "vertex";

/** Gemini's names of what an embedding is for. */
const GEMINI_TASKS: Readonly<Record<EmbeddingTask, string>> = {
  query: "RETRIEVAL_QUERY",
  document: "RETRIEVAL_DOCUMENT",
};

const DIALECTS: Readonly<Record<EmbeddingsFlavourName, string>> = {
  openai: "openai-compatible-embeddings",
  "ai-studio": "gemini-embeddings",
  vertex: "vertex-gemini-embeddings",
};

const recordsOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export class EmbeddingsHandler implements ProviderHandler {
  readonly #transports = new WeakMap<ProviderConnection, GeminiTransport>();

  constructor(
    private readonly flavour: EmbeddingsFlavourName,
    private readonly requestFields: Readonly<Record<string, unknown>>,
    private readonly knownModels: readonly string[] | undefined,
  ) {}

  async embed(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    if (request.texts.length === 0) return { vectors: [], inputTokens: 0 };
    const answer =
      this.flavour === "openai"
        ? await this.#openAi(request)
        : this.flavour === "ai-studio"
          ? await this.#aiStudio(request)
          : await this.#vertex(request);
    const asked = { texts: request.texts.length, dimensions: request.dimensions };
    return { ...answer, vectors: checkedVectors(answer.vectors, asked, DIALECTS[this.flavour]) };
  }

  capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    // a malformed service-account key fails the start and `gate check --models`, not the first call
    if (this.flavour === "vertex") VERTEX.check(connection);
    if (this.knownModels !== undefined && !this.knownModels.includes(model))
      return Promise.resolve(undefined);
    return Promise.resolve({ model, inputs: ["text"] });
  }

  /** `POST {baseUrl}/embeddings`: `data[]` by `index`, `usage.prompt_tokens`. */
  async #openAi(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    const { connection, model, texts, dimensions, signal } = request;
    const auth: Record<string, string> =
      connection.apiKey === undefined ? {} : { authorization: `Bearer ${connection.apiKey}` };
    const body = {
      ...this.requestFields,
      model,
      input: texts,
      encoding_format: "float",
      ...(dimensions === undefined ? {} : { dimensions }),
    };
    const response = await connection.fetch(`${connection.baseUrl.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", ...connection.headers, ...auth },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw await embeddingsErrorOf(response);
    const answer = await answerOf(response, DIALECTS.openai);
    return openAiAnswerOf(answer, texts);
  }

  /** `POST …/models/{id}:batchEmbedContents`: `embeddings[].values`; tokens estimated when none are reported. */
  async #aiStudio(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    const { model, texts, dimensions, taskType, signal } = request;
    const requests = texts.map((text) => ({
      model: `models/${modelIdOf(model)}`,
      content: { parts: [{ text }] },
      ...(taskType === undefined ? {} : { taskType: GEMINI_TASKS[taskType] }),
      ...(dimensions === undefined ? {} : { outputDimensionality: dimensions }),
    }));
    const transport = this.#transportOf(request.connection, AI_STUDIO);
    const response = await transport.post(model, "batchEmbedContents", { requests }, signal);
    const answer = await answerOf(response, DIALECTS["ai-studio"]);
    const embeddings = recordsOf(isRecord(answer) ? answer.embeddings : undefined);
    const vectors = embeddings.map((one, index) =>
      vectorOf(isRecord(one) ? one.values : undefined, DIALECTS["ai-studio"], index),
    );
    const usage = isRecord(answer) ? answer.usageMetadata : undefined;
    const reported = isRecord(usage) ? tokenCountOf(usage.promptTokenCount) : undefined;
    return { vectors, inputTokens: reported ?? estimatedTokensOf(texts) };
  }

  /** `POST …/models/{id}:predict`: `predictions[].embeddings.values`, each one's `statistics.token_count`. */
  async #vertex(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    const { model, texts, dimensions, taskType, signal } = request;
    const instances = texts.map((content) => ({
      content,
      ...(taskType === undefined ? {} : { task_type: GEMINI_TASKS[taskType] }),
    }));
    // a text too long fails the call: a silently cut text would be searched for what it no longer says
    const parameters = {
      autoTruncate: false,
      ...(dimensions === undefined ? {} : { outputDimensionality: dimensions }),
    };
    const transport = this.#transportOf(request.connection, VERTEX);
    const response = await transport.post(model, "predict", { instances, parameters }, signal);
    const answer = await answerOf(response, DIALECTS.vertex);
    const predictions = recordsOf(isRecord(answer) ? answer.predictions : undefined);
    const embeddings = predictions.map((one) => (isRecord(one) ? one.embeddings : undefined));
    const vectors = embeddings.map((one, index) =>
      vectorOf(isRecord(one) ? one.values : undefined, DIALECTS.vertex, index),
    );
    const inputTokens = texts.reduce((sum, text, index) => {
      const statistics = embeddings[index];
      const stats = isRecord(statistics) ? statistics.statistics : undefined;
      const count = isRecord(stats) ? tokenCountOf(stats.token_count) : undefined;
      return sum + (count ?? estimatedTokensOf([text]));
    }, 0);
    return { vectors, inputTokens };
  }

  /** One transport per connection, so one token source: concurrent calls share one exchange. */
  #transportOf(connection: ProviderConnection, flavour: GeminiFlavour): GeminiTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = new GeminiTransport({
      baseUrl: connection.baseUrl,
      fetch: connection.fetch,
      headers: connection.headers,
      auth: flavour.authOf(connection),
    });
    this.#transports.set(connection, made);
    return made;
  }
}

/** An OpenAI answer: the vectors in the order of `index`, its prompt tokens and its model. */
function openAiAnswerOf(answer: unknown, texts: readonly string[]): EmbeddingAnswer {
  const dialect = DIALECTS.openai;
  const data = recordsOf(isRecord(answer) ? answer.data : undefined);
  const ordered = orderedByIndex(data, dialect);
  const vectors = ordered.map((one, at) =>
    vectorOf(isRecord(one) ? one.embedding : undefined, dialect, at),
  );
  const usage = isRecord(answer) ? answer.usage : undefined;
  const reported = isRecord(usage)
    ? (tokenCountOf(usage.prompt_tokens) ?? tokenCountOf(usage.total_tokens))
    : undefined;
  const version = isRecord(answer) && typeof answer.model === "string" ? answer.model : undefined;
  return {
    vectors,
    inputTokens: reported ?? estimatedTokensOf(texts),
    ...(version === undefined ? {} : { modelVersion: version }),
  };
}

const indexOf = (item: unknown): number | undefined =>
  isRecord(item) && typeof item.index === "number" ? item.index : undefined;

/**
 * The items in the order of their `index` — each text's own vector, whatever order the server sent them in;
 * as sent when none has one. Indexes that are not 0 to n − 1, each once, would pair a text with another's vector.
 */
function orderedByIndex(data: readonly unknown[], dialect: string): readonly unknown[] {
  const indexes = data.map(indexOf);
  if (indexes.every((index) => index === undefined)) return data;
  const ordered: unknown[] = [];
  data.forEach((item, at) => {
    const index = indexes[at];
    if (
      index === undefined ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= data.length ||
      ordered[index] !== undefined
    )
      throw malformed(dialect, "vectors whose indexes are not 0 to n - 1, each once");
    ordered[index] = item;
  });
  return ordered;
}
