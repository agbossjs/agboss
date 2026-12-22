import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ProviderConnection } from "../handler.js";
import { secureEndpointOf } from "../../cloud/secure-endpoint.js";
import type { AzureEndpointMode } from "./azure-capabilities.js";

/** The API version `AzureOpenAIDriver` sends in `deployments` mode unless told another. */
export const AZURE_API_VERSION = "2025-04-01-preview";

/**
 * The API version sent in `foundry` mode unless told another: the one version the Azure AI Model Inference API's
 * specification (`specification/ai/data-plane/ModelInference`) defines for its `/models` routes.
 */
export const AZURE_FOUNDRY_API_VERSION = "2024-05-01-preview";

/** The API version a mode is sent with unless the driver names one. */
export const apiVersionOf = (mode: AzureEndpointMode): string =>
  mode === "foundry" ? AZURE_FOUNDRY_API_VERSION : AZURE_API_VERSION;

/**
 * The endpoint of a connection as the route's base (#1618): an `https:` URL (or `http:` to this machine), with no
 * query and no fragment — a route's own path and `api-version` are put after it, so either would change the URL a
 * key or a bearer is sent to. The text is checked, not the parsed URL: a bare `?` or `#` parses to an empty query or
 * fragment, yet stays in the URL's `href`.
 */
function azureEndpointOf(text: string, setting: string): string {
  if (/[?#]/.test(text))
    throw new ConfigError.ModelProvider({
      message: `${setting} must have no query and no fragment`,
    });
  return secureEndpointOf(text, setting).href;
}

/** The endpoint of a connection, checked as `azureEndpointOf` checks it and named by the connection's provider. */
export const connectionEndpointOf = (connection: ProviderConnection): string =>
  azureEndpointOf(connection.baseUrl, `${connection.provider}: endpoint`);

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
