import { AzureAuth } from "../../cloud/auth-descriptors.js";
import { azureSettingsOf } from "../../cloud/auth-settings.js";
import { recordOptionKeys, type OptionKeys } from "../../components/option-keys.js";
import {
  AZURE_OPENAI_DRIVER_KEYS,
  AZURE_OPENAI_EMBEDDINGS_DRIVER_KEYS,
} from "../../components/option-lists/azure.js";
import type { EmbeddingsDriverLimits } from "../embeddings/embeddings-drivers.js";
import {
  defineModelDriver,
  type ChatModelDriver,
  type DriverHeaders,
  type EmbeddingsModelDriver,
  type TextSetting,
} from "../model-driver.js";
import { ModelKind } from "../model-kind.js";
import type { AzureEndpointMode } from "./azure-capabilities.js";
import { LazyAzureEmbeddingsHandler, LazyAzureHandler } from "./azure-lazy.js";
import { apiVersionOf } from "./azure-url.js";

export type { AzureEndpointMode } from "./azure-capabilities.js";

/** What `AzureOpenAIDriver` takes: where the resource is, how it authenticates, and how a model is addressed. */
export interface AzureOpenAIDriverOptions {
  /** The resource's endpoint (`https://my-resource.openai.azure.com`), a text or an `env(…)`. */
  readonly endpoint: TextSetting;
  readonly auth: AzureAuth;
  /** `"deployments"` (default: `/openai/deployments/{deployment}/…`), `"v1"` (`/openai/v1`) or `"foundry"` (`/models`). */
  readonly mode?: AzureEndpointMode;
  /**
   * Sent in `deployments` and `foundry` modes; the `v1` API takes none. Default `2025-04-01-preview` in `deployments`
   * mode, `2024-05-01-preview` in `foundry` mode (the Azure AI Model Inference API's version).
   */
  readonly apiVersion?: string;
  /** Canonical model names (`"gpt-4.1"`, `"o4-mini"`) to the deployment names of the resource (`"corp-gpt41"`). */
  readonly deployments?: Readonly<Record<string, TextSetting>>;
  readonly headers?: DriverHeaders;
  /**
   * Models this driver serves (Foundry's catalog, a custom one). Every model is served (review 0.1.4 I-6: no list of
   * families decides it, the provider does): kept as part of the provider's identity.
   */
  readonly knownModels?: readonly string[];
}

/** What `AzureOpenAIEmbeddingsDriver` takes: the same addressing, and the limits every embeddings driver has. */
export interface AzureOpenAIEmbeddingsDriverOptions extends EmbeddingsDriverLimits {
  readonly endpoint: TextSetting;
  readonly auth: AzureAuth;
  readonly mode?: AzureEndpointMode;
  readonly apiVersion?: string;
  readonly deployments?: Readonly<Record<string, TextSetting>>;
  readonly headers?: DriverHeaders;
}

const describesSetting = (setting: TextSetting): string =>
  typeof setting === "string" ? setting : `$${setting.variable}`;

function recorded<T extends object>(
  driver: T,
  factory: string,
  options: unknown,
  allow: OptionKeys,
): T {
  recordOptionKeys(driver, factory, options, allow);
  return driver;
}

/** The deployments of a driver as settings: `deployments.gpt-4.1` → its name, read once at start. */
const deploymentSettingsOf = (
  deployments: Readonly<Record<string, TextSetting>> | undefined,
): Record<string, TextSetting> =>
  Object.fromEntries(
    Object.entries(deployments ?? {}).map(([model, name]) => [`deployments.${model}`, name]),
  );

/** What both drivers keep of their connection. */
function connectionSettings(options: {
  readonly endpoint: TextSetting;
  readonly auth: AzureAuth;
  readonly deployments?: Readonly<Record<string, TextSetting>> | undefined;
  readonly headers?: DriverHeaders | undefined;
}) {
  const azure = azureSettingsOf(options.auth);
  return {
    azure,
    settings: {
      baseUrl: options.endpoint,
      ...(azure.apiKey === undefined ? {} : { apiKey: azure.apiKey }),
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      parameters: { ...azure.parameters, ...deploymentSettingsOf(options.deployments) },
      secrets: azure.secrets,
    },
  };
}

/**
 * Azure OpenAI and Azure AI Foundry, with no OpenAI or Azure SDK: Chat Completions and its server-sent events
 * over `fetch`, with an `api-key` or a Microsoft Entra ID bearer (a service principal, Workload Identity, a
 * managed identity) renewed before it expires. `deployments` maps canonical model names (`o4-mini`) to the
 * resource's deployment names.
 */
export function AzureOpenAIDriver(options: AzureOpenAIDriverOptions): ChatModelDriver {
  const { endpoint, auth, headers, deployments, knownModels } = options;
  const mode = options.mode ?? "deployments";
  const apiVersion = options.apiVersion ?? apiVersionOf(mode);
  const { azure, settings } = connectionSettings({ endpoint, auth, deployments, headers });
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "azure-openai",
    settings,
    // part of the provider's identity: another mode or version addresses another API
    requestFields: {
      mode,
      apiVersion,
      auth: auth.kind,
      ...(knownModels === undefined ? {} : { knownModels: [...knownModels] }),
    },
    createHandler: () => new LazyAzureHandler({ auth, mode, apiVersion, knownModels }),
    describes: `azure-openai ${describesSetting(endpoint)} (${azure.label}, ${mode})`,
    auth: azure.label,
  });
  return recorded(driver, "AzureOpenAIDriver", options, AZURE_OPENAI_DRIVER_KEYS);
}

/** Azure OpenAI's embeddings (`text-embedding-3-small`, `-large`, `ada-002`), by `POST …/embeddings`. */
export function AzureOpenAIEmbeddingsDriver(
  options: AzureOpenAIEmbeddingsDriverOptions,
): EmbeddingsModelDriver {
  const { endpoint, auth, headers, deployments, maxBatchSize, knownModels } = options;
  const mode = options.mode ?? "deployments";
  const apiVersion = options.apiVersion ?? apiVersionOf(mode);
  const { azure, settings } = connectionSettings({ endpoint, auth, deployments, headers });
  const driver = defineModelDriver<ModelKind.Embeddings>({
    kind: ModelKind.Embeddings,
    dialect: "azure-openai-embeddings",
    settings,
    requestFields: {
      mode,
      apiVersion,
      auth: auth.kind,
      ...(maxBatchSize === undefined ? {} : { maxBatchSize }),
    },
    ...(knownModels === undefined ? {} : { knownModels: Object.freeze([...knownModels]) }),
    createHandler: () => new LazyAzureEmbeddingsHandler({ auth, mode, apiVersion }, knownModels),
    describes: `azure-openai-embeddings ${describesSetting(endpoint)} (${azure.label}, ${mode})`,
    auth: azure.label,
  });
  return recorded(
    driver,
    "AzureOpenAIEmbeddingsDriver",
    options,
    AZURE_OPENAI_EMBEDDINGS_DRIVER_KEYS,
  );
}
