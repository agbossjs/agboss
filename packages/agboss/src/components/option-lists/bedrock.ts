/** The keys of the Bedrock driver factories' options (#1618): each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type {
  BedrockDriverOptions,
  BedrockEmbeddingsDriverOptions,
} from "../../models/bedrock/bedrock-drivers.js";
import { optionKeys } from "../option-keys.js";

export const BEDROCK_DRIVER_KEYS = optionKeys<BedrockDriverOptions>()([
  "region",
  "auth",
  "baseUrl",
  "headers",
  "guardrail",
  "knownModels",
]);

export const BEDROCK_EMBEDDINGS_DRIVER_KEYS = optionKeys<BedrockEmbeddingsDriverOptions>()([
  "region",
  "auth",
  "baseUrl",
  "headers",
  "normalize",
  "maxBatchSize",
  "knownModels",
]);
