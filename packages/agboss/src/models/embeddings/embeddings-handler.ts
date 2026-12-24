import { GcpAuth } from "../../cloud/auth-descriptors.js";
import type { ModelCapabilities } from "../capabilities.js";
import type {
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  EmbeddingTask,
  ProviderConnection,
  ProviderHandler,
} from "../handler.js";
import { modelIdOf } from "../gemini/gemini-capabilities.js";
import { AI_STUDIO, type GeminiFlavour } from "../gemini/gemini-handler.js";
import { GeminiTransport } from "../gemini/gemini-transport.js";
import { vertexFlavourOf } from "../gemini/vertex-flavour.js";
import { isRecord } from "../calls/event-stream.js";
import {
  answerOf,
  checkedVectors,
  embeddingsErrorOf,
  estimatedTokensOf,
  openAiAnswerOf,
  openAiTokensOf,
  tokenCountOf,
  vectorOf,
} from "./embedding-wire.js";
import { billedEmbedding, inputOf, type BilledRequests } from "./billed-requests.js";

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
  readonly #vertexFlavour: GeminiFlavour;

  /** `vertexAuth`: how a Vertex driver signs in (#1618); the others have none. */
  constructor(
    private readonly flavour: EmbeddingsFlavourName,
    private readonly requestFields: Readonly<Record<string, unknown>>,
    private readonly knownModels: readonly string[] | undefined,
    vertexAuth: GcpAuth = GcpAuth.workloadIdentity(),
  ) {
    this.#vertexFlavour = vertexFlavourOf(vertexAuth);
  }

  async embed(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    if (request.texts.length === 0) return { vectors: [], inputTokens: 0 };
    return billedEmbedding(async (billed) => {
      const answer =
        this.flavour === "openai"
          ? await this.#openAi(request, billed)
          : this.flavour === "ai-studio"
            ? await this.#aiStudio(request, billed)
            : await this.#vertex(request, billed);
      const asked = { texts: request.texts.length, dimensions: request.dimensions };
      return { ...answer, vectors: checkedVectors(answer.vectors, asked, DIALECTS[this.flavour]) };
    });
  }

  capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    // a malformed service-account key fails the start and `gate check --models`, not the first call
    if (this.flavour === "vertex") this.#vertexFlavour.check(connection);
    if (this.knownModels !== undefined && !this.knownModels.includes(model))
      return Promise.resolve(undefined);
    return Promise.resolve({ model, inputs: ["text"] });
  }

  /** `POST {baseUrl}/embeddings`: `data[]` by `index`, `usage.prompt_tokens`. */
  async #openAi(request: DriverEmbeddingRequest, billed: BilledRequests): Promise<EmbeddingAnswer> {
    const { connection, model, texts, dimensions, signal } = request;
    const auth: Record<string, string> =
      connection.apiKey === undefined ? {} : { authorization: `Bearer ${connection.apiKey}` };
    // an option not asked is `undefined`, which the JSON of the body leaves out
    const body = {
      ...this.requestFields,
      model,
      input: texts,
      encoding_format: "float",
      dimensions,
    };
    const response = await connection.fetch(`${connection.baseUrl.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", ...connection.headers, ...auth },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw await embeddingsErrorOf(response);
    billed.answered(response, texts);
    const answer = await answerOf(response, DIALECTS.openai);
    billed.counted(openAiTokensOf(answer));
    return openAiAnswerOf(answer, texts, DIALECTS.openai);
  }

  /** `POST …/models/{id}:batchEmbedContents`: `embeddings[].values`; tokens estimated when none are reported. */
  async #aiStudio(
    request: DriverEmbeddingRequest,
    billed: BilledRequests,
  ): Promise<EmbeddingAnswer> {
    const { model, texts, dimensions, taskType, signal } = request;
    const requests = texts.map((text) => ({
      model: `models/${modelIdOf(model)}`,
      content: { parts: [{ text }] },
      // an option not asked is `undefined`, which the JSON of the body leaves out
      taskType: taskType && GEMINI_TASKS[taskType],
      outputDimensionality: dimensions,
    }));
    const transport = this.#transportOf(request.connection, AI_STUDIO);
    const response = await transport.post(model, "batchEmbedContents", { requests }, signal);
    billed.answered(response, texts);
    const answer = await answerOf(response, DIALECTS["ai-studio"]);
    const usage = isRecord(answer) ? answer.usageMetadata : undefined;
    billed.counted(isRecord(usage) ? tokenCountOf(usage.promptTokenCount) : undefined);
    const embeddings = recordsOf(isRecord(answer) ? answer.embeddings : undefined);
    const vectors = embeddings.map((one, index) =>
      vectorOf(isRecord(one) ? one.values : undefined, DIALECTS["ai-studio"], index),
    );
    return { vectors, ...inputOf(billed) };
  }

  /** `POST …/models/{id}:predict`: `predictions[].embeddings.values`, each one's `statistics.token_count`. */
  async #vertex(request: DriverEmbeddingRequest, billed: BilledRequests): Promise<EmbeddingAnswer> {
    const { model, texts, dimensions, taskType, signal } = request;
    const instances = texts.map((content) => ({
      content,
      task_type: taskType && GEMINI_TASKS[taskType],
    }));
    // a text too long fails the call: a silently cut text would be searched for what it no longer says
    const parameters = { autoTruncate: false, outputDimensionality: dimensions };
    const transport = this.#transportOf(request.connection, this.#vertexFlavour);
    const response = await transport.post(model, "predict", { instances, parameters }, signal);
    billed.answered(response, texts);
    const answer = await answerOf(response, DIALECTS.vertex);
    const predictions = recordsOf(isRecord(answer) ? answer.predictions : undefined);
    const embeddings = predictions.map((one) => (isRecord(one) ? one.embeddings : undefined));
    const counts = embeddings.map((one) => {
      const stats = isRecord(one) ? one.statistics : undefined;
      return isRecord(stats) ? tokenCountOf(stats.token_count) : undefined;
    });
    const inputTokens = texts.reduce(
      (sum, text, index) => sum + (counts[index] ?? estimatedTokensOf([text])),
      0,
    );
    billed.counted(
      inputTokens,
      texts.some((_text, index) => counts[index] === undefined),
    );
    const vectors = embeddings.map((one, index) =>
      vectorOf(isRecord(one) ? one.values : undefined, DIALECTS.vertex, index),
    );
    return { vectors, ...inputOf(billed) };
  }

  /** One transport per connection, so one token source: concurrent calls share one exchange. */
  #transportOf(connection: ProviderConnection, flavour: GeminiFlavour): GeminiTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = new GeminiTransport({
      baseUrl: connection.baseUrl,
      fetch: connection.fetch,
      // read for each request: a rotated header is the next one's (#1619)
      get headers() {
        return connection.headers;
      },
      auth: flavour.authOf(connection),
    });
    this.#transports.set(connection, made);
    return made;
  }
}
