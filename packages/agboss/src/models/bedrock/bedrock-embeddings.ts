import { ConfigError } from "../../core/error-families/config-errors.js";
import { isRecord, parsedJson, NOT_JSON } from "../calls/event-stream.js";
import type { ModelCapabilities } from "../capabilities.js";
import type {
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  ProviderConnection,
  ProviderHandler,
} from "../handler.js";
import {
  checkedVectors,
  estimatedTokensOf,
  tokenCountOf,
  tooLongRefusalOf,
  vectorOf,
} from "../embeddings/embedding-wire.js";
import { baseModelOf } from "./bedrock-capabilities.js";
import { embeddingFamilyOf as familyOf } from "./bedrock-embedding-family.js";
import { transportOf, type BedrockProtocol } from "./bedrock-handler.js";
import type { BedrockTransport } from "./bedrock-transport.js";

/**
 * What speaks Bedrock's embedding models (#1618), with no SDK: `InvokeModel` (`POST /model/{id}/invoke`) in
 * the dialect of the model's family — Amazon Titan Text Embeddings (one text a request, so a batch is one
 * request after the other through the provider's `fetch`: its gate, retries and breaker see each), Cohere
 * Embed v3 and v4 (the batch's texts in one request, `truncate: "NONE"`) and Amazon Nova's. How many texts a
 * request holds and how long one may be is the provider's to say: a refusal is a typed error, and a text too
 * long fails the call — a silently cut text would be searched for what it no longer says.
 */

const DIALECT = "bedrock-embeddings";
const TOKEN_HEADER = "x-amzn-bedrock-input-token-count";

/** What one request returned: its vectors and the tokens it read. */
interface Part {
  readonly vectors: readonly Float32Array[];
  readonly tokens: number | undefined;
}

const malformed = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${DIALECT}: the embeddings API sent ${what}` });

async function jsonOf(response: Response): Promise<unknown> {
  const body = parsedJson(await response.text());
  if (body === NOT_JSON) throw malformed("an answer that is no JSON");
  return body;
}

const tokensOfHeader = (response: Response): number | undefined => {
  const value = response.headers.get(TOKEN_HEADER);
  return value === null ? undefined : tokenCountOf(Number(value));
};

export class BedrockEmbeddingsHandler implements ProviderHandler {
  readonly #transports = new WeakMap<ProviderConnection, BedrockTransport>();

  constructor(
    private readonly protocol: BedrockProtocol,
    private readonly knownModels: readonly string[] | undefined,
    private readonly normalize: boolean,
  ) {}

  capabilities(model: string): Promise<ModelCapabilities | undefined> {
    const served = this.knownModels === undefined || this.knownModels.includes(model);
    return Promise.resolve(
      served && familyOf(model) !== undefined ? { model, inputs: ["text"] } : undefined,
    );
  }

  async embed(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    if (request.texts.length === 0) return { vectors: [], inputTokens: 0 };
    const family = familyOf(request.model);
    if (family === undefined) throw malformed(`no known embedding family for ${request.model}`);
    const parts =
      family === "cohere" ? [await this.#cohere(request)] : await this.#perText(request, family);
    const vectors = parts.flatMap((part) => part.vectors);
    const reported = parts.map((part) => part.tokens);
    const inputTokens = reported.every((tokens) => tokens !== undefined)
      ? reported.reduce<number>((sum, tokens) => sum + tokens, 0)
      : estimatedTokensOf(request.texts);
    const asked = { texts: request.texts.length, dimensions: request.dimensions };
    return { vectors: checkedVectors(vectors, asked, DIALECT), inputTokens };
  }

  async #invoke(request: DriverEmbeddingRequest, body: unknown): Promise<Response> {
    const transport =
      this.#transports.get(request.connection) ?? transportOf(this.protocol, request.connection);
    this.#transports.set(request.connection, transport);
    try {
      return await transport.post({
        model: request.model,
        operation: "invoke",
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      throw tooLongRefusalOf(error, DIALECT) ?? error;
    }
  }

  /** Titan and Nova take one text a request: one after the other. */
  async #perText(
    request: DriverEmbeddingRequest,
    family: Exclude<ReturnType<typeof familyOf>, "cohere" | undefined>,
  ): Promise<Part[]> {
    const parts: Part[] = [];
    for (const text of request.texts) {
      request.signal?.throwIfAborted();
      const body =
        family === "titan" ? titanBodyOf(request, text, this.normalize) : novaBodyOf(request, text);
      const response = await this.#invoke(request, body);
      const answer = await jsonOf(response);
      parts.push(family === "titan" ? titanPartOf(answer, response) : novaPartOf(answer, response));
    }
    return parts;
  }

  /** Cohere takes the batch's texts in one request (`maxBatchSize` bounds the batch, the provider the request). */
  async #cohere(request: DriverEmbeddingRequest): Promise<Part> {
    const body = {
      texts: request.texts,
      input_type: request.taskType === "query" ? "search_query" : "search_document",
      embedding_types: ["float"],
      truncate: "NONE",
      // Stryker disable next-line ConditionalExpression: equivalent: the body is JSON.stringify'd, which drops a field whose value is undefined
      ...(request.dimensions === undefined ? {} : { output_dimension: request.dimensions }),
    };
    const response = await this.#invoke(request, body);
    const answer = await jsonOf(response);
    const embeddings = isRecord(answer) ? answer.embeddings : undefined;
    // v3 answers a list; with `embedding_types` the vectors are under their type
    const floats = Array.isArray(embeddings)
      ? embeddings
      : isRecord(embeddings)
        ? embeddings.float
        : undefined;
    if (!Array.isArray(floats)) throw malformed("no embeddings");
    return {
      vectors: (floats as unknown[]).map((one, index) => vectorOf(one, DIALECT, index)),
      tokens: tokensOfHeader(response),
    };
  }
}

/** `{ inputText }` and, for Titan v2, `dimensions` and `normalize` (default true). */
function titanBodyOf(
  request: DriverEmbeddingRequest,
  text: string,
  normalize: boolean,
): Record<string, unknown> {
  const v2 = baseModelOf(request.model).includes("-v2");
  return {
    inputText: text,
    ...(v2 ? { normalize } : {}),
    // Stryker disable next-line ConditionalExpression: equivalent: the body is JSON.stringify'd, which drops a field whose value is undefined
    ...(request.dimensions === undefined ? {} : { dimensions: request.dimensions }),
  };
}

function titanPartOf(answer: unknown, response: Response): Part {
  const vector = isRecord(answer) ? answer.embedding : undefined;
  const counted = isRecord(answer) ? tokenCountOf(answer.inputTextTokenCount) : undefined;
  return {
    vectors: [vectorOf(vector, DIALECT, 0)],
    tokens: counted ?? tokensOfHeader(response),
  };
}

/** Nova's single embedding of one text; a query is retrieved with `TEXT_RETRIEVAL`, a document indexed generic. */
function novaBodyOf(request: DriverEmbeddingRequest, text: string): Record<string, unknown> {
  return {
    schemaVersion: "nova-multimodal-embed-v1",
    taskType: "SINGLE_EMBEDDING",
    singleEmbeddingParams: {
      embeddingPurpose: request.taskType === "query" ? "TEXT_RETRIEVAL" : "GENERIC_INDEX",
      // Stryker disable next-line ConditionalExpression: equivalent: the body is JSON.stringify'd, which drops a field whose value is undefined
      ...(request.dimensions === undefined ? {} : { embeddingDimension: request.dimensions }),
      text: { truncationMode: "NONE", value: text },
    },
  };
}

function novaPartOf(answer: unknown, response: Response): Part {
  const list = isRecord(answer) ? answer.embeddings : undefined;
  const first: unknown = Array.isArray(list) ? list[0] : undefined;
  const vector = isRecord(first) ? first.embedding : undefined;
  return { vectors: [vectorOf(vector, DIALECT, 0)], tokens: tokensOfHeader(response) };
}
