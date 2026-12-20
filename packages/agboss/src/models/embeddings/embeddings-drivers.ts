import { ConfigError } from "../../core/error-families/config-errors.js";
import { recordOptionKeys, type OptionKeys } from "../../components/option-keys.js";
import {
  GEMINI_EMBEDDINGS_DRIVER_KEYS,
  OPENAI_COMPATIBLE_EMBEDDINGS_DRIVER_KEYS,
  VERTEX_GEMINI_EMBEDDINGS_DRIVER_KEYS,
} from "../../components/option-lists/embeddings.js";
import type { SecretRef } from "../../environments/env-ref.js";
import { GEMINI_API_URL, vertexEndpointOf } from "../gemini/gemini-drivers.js";
import {
  defineModelDriver,
  type DriverConnectionSettings,
  type DriverHeaders,
  type EmbeddingsModelDriver,
  type TextSetting,
} from "../model-driver.js";
import { ModelKind } from "../model-kind.js";
import { LazyEmbeddingsHandler } from "./embeddings-lazy.js";

/**
 * The embeddings drivers (#1519): zero-SDK, `fetch` only, each the value of `@ModelProvider({ driver })`
 * of a `ModelKind.Embeddings` provider — an OpenAI-compatible `/embeddings` (OpenAI, Ollama, vLLM, TEI,
 * LiteLLM, Jina), Gemini's `batchEmbedContents` on AI Studio and Vertex AI's `predict`.
 */

/** The most texts one request may carry: OpenAI's own limit. */
export const MOST_BATCH_SIZE = 2048;

/** What every embeddings driver takes besides its connection. */
export interface EmbeddingsDriverLimits {
  /**
   * The most texts sent in one request; a longer list is split into requests of at most this many. No default: without it
   * all the texts go in one request and a provider that takes fewer refuses it, a typed error; set its ceiling here.
   */
  readonly maxBatchSize?: number;
  /** The models the server serves; a `@Rag({ embeddingModel })` outside it is `[model.unserved-embedding-model]`. Omit: any. */
  readonly knownModels?: readonly string[];
}

/** What `OpenAiCompatibleEmbeddingsDriver` takes: the connection, its limits, and fields added to every body. */
export interface OpenAiCompatibleEmbeddingsDriverOptions
  extends DriverConnectionSettings, EmbeddingsDriverLimits {
  /** Fields the server takes besides OpenAI's, sent with every request (`{ input_type: "query" }`, `{ truncate: "NONE" }`). */
  readonly requestFields?: Readonly<Record<string, unknown>>;
}

/** What `GeminiEmbeddingsDriver` takes: the API key, and where the API is when it is not Google's. */
export interface GeminiEmbeddingsDriverOptions extends EmbeddingsDriverLimits {
  /** The AI Studio API key, sent as `x-goog-api-key`. */
  readonly apiKey: SecretRef;
  /** Default `https://generativelanguage.googleapis.com/v1beta`. */
  readonly baseUrl?: TextSetting;
  /** Headers added to every request. */
  readonly headers?: DriverHeaders;
}

/** What `VertexGeminiEmbeddingsDriver` takes: the project and region, and the service-account key. */
export interface VertexGeminiEmbeddingsDriverOptions extends EmbeddingsDriverLimits {
  /** The Google Cloud project that is billed. */
  readonly project: TextSetting;
  /** The region (`us-central1`), or `global`. */
  readonly location: TextSetting;
  /** The service-account key (its JSON) held in a secret. */
  readonly credentials: SecretRef;
  /** The OAuth2 token endpoint; default the key's own `token_uri`, else Google's. */
  readonly tokenUrl?: TextSetting;
  /** Headers added to every request. */
  readonly headers?: DriverHeaders;
}

const describesSetting = (setting: TextSetting): string =>
  typeof setting === "string" ? setting : `$${setting.variable}`;

/** A batch size that is a whole number from 1 to 2048, else refused where the driver is made. */
function checkedBatchSize(factory: string, size: number | undefined): Record<string, number> {
  if (size === undefined) return {};
  if (!Number.isInteger(size) || size < 1 || size > MOST_BATCH_SIZE)
    throw new ConfigError.ModelProvider({
      message: `${factory}: maxBatchSize is not a whole number from 1 to ${String(MOST_BATCH_SIZE)}`,
    });
  return { maxBatchSize: size };
}

/** The models a driver serves, copied and frozen; none given: any. */
const knownOf = (models: readonly string[] | undefined): { knownModels?: readonly string[] } =>
  models === undefined ? {} : { knownModels: Object.freeze([...models]) };

function recorded<T extends object>(
  driver: T,
  factory: string,
  options: unknown,
  allow: OptionKeys,
): T {
  recordOptionKeys(driver, factory, options, allow);
  return driver;
}

/** Any OpenAI-compatible `/embeddings` server: OpenAI, Ollama, vLLM, TEI, LiteLLM, Jina, Voyage's compatible API. */
export function OpenAiCompatibleEmbeddingsDriver(
  options: OpenAiCompatibleEmbeddingsDriverOptions,
): EmbeddingsModelDriver {
  const { baseUrl, apiKey, headers, requestFields = {}, maxBatchSize, knownModels } = options;
  const fields = {
    ...requestFields,
    ...checkedBatchSize("OpenAiCompatibleEmbeddingsDriver", maxBatchSize),
  };
  const driver = defineModelDriver<ModelKind.Embeddings>({
    kind: ModelKind.Embeddings,
    dialect: "openai-compatible-embeddings",
    settings: {
      baseUrl,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(headers === undefined ? {} : { headers }),
    },
    requestFields: fields,
    ...knownOf(knownModels),
    createHandler: () => new LazyEmbeddingsHandler("openai", requestFields, knownModels),
    describes: `openai-compatible-embeddings ${describesSetting(baseUrl)}`,
  });
  return recorded(
    driver,
    "OpenAiCompatibleEmbeddingsDriver",
    options,
    OPENAI_COMPATIBLE_EMBEDDINGS_DRIVER_KEYS,
  );
}

/** Gemini's embeddings on Google AI Studio: the API key as `x-goog-api-key`, `batchEmbedContents`. */
export function GeminiEmbeddingsDriver(
  options: GeminiEmbeddingsDriverOptions,
): EmbeddingsModelDriver {
  const { apiKey, baseUrl = GEMINI_API_URL, headers, maxBatchSize, knownModels } = options;
  const driver = defineModelDriver<ModelKind.Embeddings>({
    kind: ModelKind.Embeddings,
    dialect: "gemini-embeddings",
    settings: { baseUrl, apiKey, ...(headers === undefined ? {} : { headers }) },
    requestFields: checkedBatchSize("GeminiEmbeddingsDriver", maxBatchSize),
    ...knownOf(knownModels),
    createHandler: () => new LazyEmbeddingsHandler("ai-studio", {}, knownModels),
    describes: `gemini-embeddings ${describesSetting(baseUrl)}`,
  });
  return recorded(driver, "GeminiEmbeddingsDriver", options, GEMINI_EMBEDDINGS_DRIVER_KEYS);
}

/** Gemini's and Google's text embeddings on Vertex AI: a service-account key exchanged for an OAuth2 token, `predict`. */
export function VertexGeminiEmbeddingsDriver(
  options: VertexGeminiEmbeddingsDriverOptions,
): EmbeddingsModelDriver {
  const { project, location, credentials, tokenUrl, headers, maxBatchSize, knownModels } = options;
  const where = `${describesSetting(project)}/${describesSetting(location)}`;
  const driver = defineModelDriver<ModelKind.Embeddings>({
    kind: ModelKind.Embeddings,
    dialect: "vertex-gemini-embeddings",
    settings: {
      baseUrl: `vertex-ai://${where}`,
      apiKey: credentials,
      ...(headers === undefined ? {} : { headers }),
      parameters: { project, location, ...(tokenUrl === undefined ? {} : { tokenUrl }) },
    },
    requestFields: checkedBatchSize("VertexGeminiEmbeddingsDriver", maxBatchSize),
    ...knownOf(knownModels),
    endpointOf: vertexEndpointOf,
    createHandler: () => new LazyEmbeddingsHandler("vertex", {}, knownModels),
    describes: `vertex-gemini-embeddings ${where}`,
  });
  return recorded(
    driver,
    "VertexGeminiEmbeddingsDriver",
    options,
    VERTEX_GEMINI_EMBEDDINGS_DRIVER_KEYS,
  );
}
