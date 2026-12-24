import { textWithin } from "../../cloud/bounded-body.js";
import { isRecord, parsedJson, NOT_JSON } from "../calls/event-stream.js";
import { MOST_ANSWER_BYTES } from "./bedrock-errors.js";
import type { ModelCapabilities } from "../capabilities.js";
import type {
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  ProviderConnection,
  ProviderHandler,
} from "../handler.js";
import { checkedVectors, tooLongRefusalOf, vectorOf } from "../embeddings/embedding-wire.js";
import { billedEmbedding, inputOf, type BilledRequests } from "../embeddings/billed-requests.js";
import {
  DIALECT,
  malformed,
  novaBodyOf,
  novaVectorOf,
  titanBodyOf,
  titanTokensOf,
  titanVectorOf,
  tokensOfHeader,
} from "./bedrock-embedding-parts.js";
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

async function jsonOf(response: Response): Promise<unknown> {
  const body = parsedJson(
    await textWithin(response, MOST_ANSWER_BYTES, `${DIALECT}: the embeddings API`),
  );
  if (body === NOT_JSON) throw malformed("an answer that is no JSON");
  return body;
}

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
    return billedEmbedding(async (billed) => {
      const vectors =
        family === "cohere"
          ? await this.#cohere(request, billed)
          : await this.#perText(request, family, billed);
      const asked = { texts: request.texts.length, dimensions: request.dimensions };
      return {
        vectors: checkedVectors(vectors, asked, DIALECT),
        ...inputOf(billed),
      };
    });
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
      const call = {
        dialect: DIALECT,
        provider: request.connection.provider,
        model: request.model,
      };
      throw tooLongRefusalOf(error, call) ?? error;
    }
  }

  /** Titan and Nova take one text a request: one after the other. */
  async #perText(
    request: DriverEmbeddingRequest,
    family: Exclude<ReturnType<typeof familyOf>, "cohere" | undefined>,
    billed: BilledRequests,
  ): Promise<Float32Array[]> {
    const vectors: Float32Array[] = [];
    for (const text of request.texts) {
      request.signal?.throwIfAborted();
      const body =
        family === "titan" ? titanBodyOf(request, text, this.normalize) : novaBodyOf(request, text);
      const response = await this.#invoke(request, body);
      billed.answered(response, [text], tokensOfHeader(response));
      const answer = await jsonOf(response);
      if (family === "titan") billed.counted(titanTokensOf(answer));
      vectors.push(family === "titan" ? titanVectorOf(answer) : novaVectorOf(answer));
    }
    return vectors;
  }

  /** Cohere takes the batch's texts in one request (`maxBatchSize` bounds the batch, the provider the request). */
  async #cohere(request: DriverEmbeddingRequest, billed: BilledRequests): Promise<Float32Array[]> {
    const body = {
      texts: request.texts,
      input_type: request.taskType === "query" ? "search_query" : "search_document",
      embedding_types: ["float"],
      truncate: "NONE",
      // JSON.stringify leaves out a dimension that is not asked for
      output_dimension: request.dimensions,
    };
    const response = await this.#invoke(request, body);
    billed.answered(response, request.texts, tokensOfHeader(response));
    const answer = await jsonOf(response);
    const embeddings = isRecord(answer) ? answer.embeddings : undefined;
    // v3 answers a list; with `embedding_types` the vectors are under their type
    const floats = Array.isArray(embeddings)
      ? embeddings
      : isRecord(embeddings)
        ? embeddings.float
        : undefined;
    if (!Array.isArray(floats)) throw malformed("no embeddings");
    return (floats as unknown[]).map((one, index) => vectorOf(one, DIALECT, index));
  }
}
