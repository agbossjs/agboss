import { ConfigError } from "../../core/error-families/config-errors.js";
import { isRecord } from "../calls/event-stream.js";
import type { DriverEmbeddingRequest } from "../handler.js";
import { estimatedTokensOf, tokenCountOf, vectorOf } from "../embeddings/embedding-wire.js";
import { baseModelOf } from "./bedrock-capabilities.js";

/** The request bodies and answers of Bedrock's embedding families (#1618), and what the requests of one call billed. */

export const DIALECT = "bedrock-embeddings";
const TOKEN_HEADER = "x-amzn-bedrock-input-token-count";

/** What one request returned: its vectors and the tokens it read. */
export interface Part {
  readonly vectors: readonly Float32Array[];
  readonly tokens: number | undefined;
}

export const malformed = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${DIALECT}: the embeddings API sent ${what}` });

export const tokensOfHeader = (response: Response): number | undefined => {
  const value = response.headers.get(TOKEN_HEADER);
  return value === null ? undefined : tokenCountOf(Number(value));
};

/**
 * The requests of one call the provider answered — each billed once answered, whether or not its answer can be
 * read (review 0.1.4 I-4): their texts and the tokens each reported.
 */
export class Billed {
  readonly #texts: string[] = [];
  readonly #tokens: (number | undefined)[] = [];

  /** A request of `texts` answered, its tokens as reported so far (its header's). */
  answered(texts: readonly string[], tokens: number | undefined): void {
    this.#texts.push(...texts);
    this.#tokens.push(tokens);
  }

  /** The last answered request's tokens as its answer counted them. */
  counted(tokens: number | undefined): void {
    this.#tokens[this.#tokens.length - 1] = tokens;
  }

  get isEmpty(): boolean {
    return this.#tokens.length === 0;
  }

  /** The tokens billed: the sum reported when every request reported its own, else an estimate of their texts. */
  inputTokens(): number {
    const reported = this.#tokens;
    return reported.every((tokens) => tokens !== undefined)
      ? reported.reduce<number>((sum, tokens) => sum + tokens, 0)
      : estimatedTokensOf(this.#texts);
  }
}

/** `{ inputText }` and, for Titan v2, `dimensions` and `normalize` (default true). */
export function titanBodyOf(
  request: DriverEmbeddingRequest,
  text: string,
  normalize: boolean,
): Record<string, unknown> {
  const v2 = baseModelOf(request.model).includes("-v2");
  return {
    inputText: text,
    ...(v2 ? { normalize } : {}),
    dimensions: request.dimensions,
  };
}

export function titanPartOf(answer: unknown, response: Response): Part {
  const vector = isRecord(answer) ? answer.embedding : undefined;
  const counted = isRecord(answer) ? tokenCountOf(answer.inputTextTokenCount) : undefined;
  return {
    vectors: [vectorOf(vector, DIALECT, 0)],
    tokens: counted ?? tokensOfHeader(response),
  };
}

/** Nova's single embedding of one text; a query is retrieved with `TEXT_RETRIEVAL`, a document indexed generic. */
export function novaBodyOf(request: DriverEmbeddingRequest, text: string): Record<string, unknown> {
  return {
    schemaVersion: "nova-multimodal-embed-v1",
    taskType: "SINGLE_EMBEDDING",
    singleEmbeddingParams: {
      embeddingPurpose: request.taskType === "query" ? "TEXT_RETRIEVAL" : "GENERIC_INDEX",
      embeddingDimension: request.dimensions,
      text: { truncationMode: "NONE", value: text },
    },
  };
}

export function novaPartOf(answer: unknown, response: Response): Part {
  const list = isRecord(answer) ? answer.embeddings : undefined;
  const first: unknown = Array.isArray(list) ? list[0] : undefined;
  const vector = isRecord(first) ? first.embedding : undefined;
  return { vectors: [vectorOf(vector, DIALECT, 0)], tokens: tokensOfHeader(response) };
}
