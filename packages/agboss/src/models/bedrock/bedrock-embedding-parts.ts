import { ConfigError } from "../../core/error-families/config-errors.js";
import { isRecord } from "../calls/event-stream.js";
import type { DriverEmbeddingRequest } from "../handler.js";
import { tokenCountOf, vectorOf } from "../embeddings/embedding-wire.js";
import { baseModelOf } from "./bedrock-capabilities.js";

/** The request bodies and answers of Bedrock's embedding families (#1618). */

export const DIALECT = "bedrock-embeddings";
const TOKEN_HEADER = "x-amzn-bedrock-input-token-count";

export const malformed = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${DIALECT}: the embeddings API sent ${what}` });

export const tokensOfHeader = (response: Response): number | undefined => {
  const value = response.headers.get(TOKEN_HEADER);
  return value === null ? undefined : tokenCountOf(Number(value));
};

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

/** The tokens Titan's answer counted, if it did. */
export const titanTokensOf = (answer: unknown): number | undefined =>
  isRecord(answer) ? tokenCountOf(answer.inputTextTokenCount) : undefined;

export const titanVectorOf = (answer: unknown): Float32Array =>
  vectorOf(isRecord(answer) ? answer.embedding : undefined, DIALECT, 0);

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

export function novaVectorOf(answer: unknown): Float32Array {
  const list = isRecord(answer) ? answer.embeddings : undefined;
  const first: unknown = Array.isArray(list) ? list[0] : undefined;
  return vectorOf(isRecord(first) ? first.embedding : undefined, DIALECT, 0);
}
