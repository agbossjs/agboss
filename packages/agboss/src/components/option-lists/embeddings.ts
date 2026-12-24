/** The keys of the embeddings driver factories' options (#1519): each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type {
  GeminiEmbeddingsDriverOptions,
  OpenAiCompatibleEmbeddingsDriverOptions,
  VertexGeminiEmbeddingsDriverOptions,
} from "../../models/embeddings/embeddings-drivers.js";
import { optionKeys } from "../option-keys.js";

export const OPENAI_COMPATIBLE_EMBEDDINGS_DRIVER_KEYS =
  optionKeys<OpenAiCompatibleEmbeddingsDriverOptions>()([
    "baseUrl",
    "apiKey",
    "headers",
    "requestFields",
    "maxBatchSize",
    "knownModels",
  ]);

export const GEMINI_EMBEDDINGS_DRIVER_KEYS = optionKeys<GeminiEmbeddingsDriverOptions>()([
  "apiKey",
  "baseUrl",
  "headers",
  "maxBatchSize",
  "knownModels",
]);

export const VERTEX_GEMINI_EMBEDDINGS_DRIVER_KEYS =
  optionKeys<VertexGeminiEmbeddingsDriverOptions>()([
    "project",
    "location",
    "auth",
    "credentials",
    "tokenUrl",
    "headers",
    "maxBatchSize",
    "knownModels",
  ]);
