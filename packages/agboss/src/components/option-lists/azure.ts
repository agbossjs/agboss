/** The keys of the Azure OpenAI driver factories' options (#1618): each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type {
  AzureOpenAIDriverOptions,
  AzureOpenAIEmbeddingsDriverOptions,
} from "../../models/azure/azure-drivers.js";
import { optionKeys } from "../option-keys.js";

export const AZURE_OPENAI_DRIVER_KEYS = optionKeys<AzureOpenAIDriverOptions>()([
  "endpoint",
  "auth",
  "mode",
  "apiVersion",
  "deployments",
  "headers",
  "knownModels",
]);

export const AZURE_OPENAI_EMBEDDINGS_DRIVER_KEYS = optionKeys<AzureOpenAIEmbeddingsDriverOptions>()(
  [
    "endpoint",
    "auth",
    "mode",
    "apiVersion",
    "deployments",
    "headers",
    "maxBatchSize",
    "knownModels",
  ],
);
