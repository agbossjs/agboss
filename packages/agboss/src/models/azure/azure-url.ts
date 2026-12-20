import { ConfigError } from "../../core/error-families/config-errors.js";
import type { AzureEndpointMode } from "./azure-capabilities.js";

/** The API version `AzureOpenAIDriver` sends in `deployments` and `foundry` modes unless told another. */
export const AZURE_API_VERSION = "2025-04-01-preview";

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** How the driver reaches one operation of its API. */
export interface AzureRoute {
  readonly mode: AzureEndpointMode;
  readonly apiVersion: string;
  readonly endpoint: string;
  /** The model's deployment (its canonical name when no `deployments` entry names it). */
  readonly deployment: string;
}

/** `deployment` as one URL path segment: a value with a `/`, a `?` or a space would change the URL it is put in. */
function segmentOf(deployment: string): string {
  if (!SEGMENT.test(deployment))
    throw new ConfigError.ModelProvider({
      message: "AzureOpenAIDriver: a deployment name is not a plain identifier",
    });
  return deployment;
}

/** The URL of `operation` (`chat/completions`, `embeddings`) and the `model` field the body carries, if the mode has one. */
export function azureRequestOf(
  route: AzureRoute,
  operation: string,
): { readonly url: string; readonly model: string | undefined } {
  const endpoint = route.endpoint.replace(/\/+$/, "");
  const version = `api-version=${encodeURIComponent(route.apiVersion)}`;
  switch (route.mode) {
    case "deployments":
      return {
        url: `${endpoint}/openai/deployments/${segmentOf(route.deployment)}/${operation}?${version}`,
        model: undefined,
      };
    case "v1":
      return { url: `${endpoint}/openai/v1/${operation}`, model: route.deployment };
    case "foundry":
      return { url: `${endpoint}/models/${operation}?${version}`, model: route.deployment };
  }
}

/** The deployment of a canonical model: the driver's `deployments` entry (read), else the model's own name. */
export function deploymentOf(
  model: string,
  parameters: Readonly<Record<string, string>> | undefined,
): string {
  return parameters?.[`deployments.${model}`] ?? model;
}
