import { AwsAuth } from "../../cloud/auth-descriptors.js";
import { awsSettingsOf } from "../../cloud/auth-settings.js";
import { recordOptionKeys, type OptionKeys } from "../../components/option-keys.js";
import {
  BEDROCK_DRIVER_KEYS,
  BEDROCK_EMBEDDINGS_DRIVER_KEYS,
} from "../../components/option-lists/bedrock.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { EmbeddingsDriverLimits } from "../embeddings/embeddings-drivers.js";
import {
  defineModelDriver,
  type ChatModelDriver,
  type DriverHeaders,
  type EmbeddingsModelDriver,
  type TextSetting,
} from "../model-driver.js";
import { ModelKind } from "../model-kind.js";
import { LazyBedrockEmbeddingsHandler, LazyBedrockHandler } from "./bedrock-lazy.js";

/** What `BedrockDriver` takes: the region, how it authenticates, and what it adds to the Converse API. */
export interface BedrockDriverOptions {
  /** The AWS region (`us-east-1`), a text or an `env(…)`. */
  readonly region: TextSetting;
  /** Default `AwsAuth.iam()`: the role the workload runs as. */
  readonly auth?: AwsAuth;
  /** Default `https://bedrock-runtime.${region}.amazonaws.com`; a VPC endpoint, a proxy or a stub otherwise. */
  readonly baseUrl?: TextSetting;
  readonly headers?: DriverHeaders;
  /** A Bedrock Guardrail applied to every call. */
  readonly guardrail?: {
    readonly guardrailIdentifier: TextSetting;
    readonly guardrailVersion: TextSetting;
  };
  /** Custom models and application inference profiles (their ARNs) this driver serves; the rest are told by their id. */
  readonly knownModels?: readonly string[];
}

/** What `BedrockEmbeddingsDriver` takes: the region, how it authenticates, and the limits every embeddings driver has. */
export interface BedrockEmbeddingsDriverOptions extends EmbeddingsDriverLimits {
  readonly region: TextSetting;
  /** Default `AwsAuth.iam()`. */
  readonly auth?: AwsAuth;
  /** Default `https://bedrock-runtime.${region}.amazonaws.com`. */
  readonly baseUrl?: TextSetting;
  readonly headers?: DriverHeaders;
  /** Titan Text Embeddings v2's `normalize` flag; default `true`. */
  readonly normalize?: boolean;
}

const describesSetting = (setting: TextSetting): string =>
  typeof setting === "string" ? setting : `$${setting.variable}`;

const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

/** The runtime endpoint of a region (the China partition's has its own suffix), or the base URL the driver was given. */
export function bedrockEndpointOf(parameters: Readonly<Record<string, string>>): string {
  if (parameters.baseUrl !== undefined) return parameters.baseUrl;
  const { region } = parameters;
  // Stryker disable next-line ConditionalExpression: equivalent: an undefined region fails the pattern too (RegExp.test reads it as "undefined"); the check narrows the type
  if (region === undefined || !REGION.test(region))
    throw new ConfigError.ModelProvider({
      message: "BedrockDriver: region is not a region name (us-east-1)",
    });
  return `https://bedrock-runtime.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
}

function recorded<T extends object>(
  driver: T,
  factory: string,
  options: unknown,
  allow: OptionKeys,
): T {
  recordOptionKeys(driver, factory, options, allow);
  return driver;
}

/** The settings both drivers keep of their connection. */
function connectionSettings(options: {
  readonly region: TextSetting;
  readonly auth?: AwsAuth | undefined;
  readonly baseUrl?: TextSetting | undefined;
  readonly headers?: DriverHeaders | undefined;
  readonly extra?: Readonly<Record<string, TextSetting>>;
}) {
  const aws = awsSettingsOf(options.auth ?? AwsAuth.iam());
  return {
    aws,
    settings: {
      baseUrl: options.baseUrl ?? `bedrock-runtime://${describesSetting(options.region)}`,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      parameters: {
        region: options.region,
        ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
        ...aws.parameters,
        ...options.extra,
      },
      secrets: aws.secrets,
    },
  };
}

/**
 * Claude, Nova, Llama, Mistral, DeepSeek and the rest on Amazon Bedrock, with no AWS SDK: `Converse` and
 * `ConverseStream`, signed with SigV4 by the workload's IAM role (or by keys in secrets). Prompt caching
 * (`cachePoint`), extended thinking with its signatures, images, documents and video, and Guardrails are
 * kept; `usage` is counted with the cached tokens in (`inputTokens`).
 */
export function BedrockDriver(options: BedrockDriverOptions): ChatModelDriver {
  const { region, auth = AwsAuth.iam(), baseUrl, headers, guardrail, knownModels } = options;
  const { aws, settings } = connectionSettings({
    region,
    auth,
    baseUrl,
    headers,
    extra: { ...guardrail },
  });
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "bedrock",
    settings,
    // part of the provider's identity: another auth, models or guardrail may be another upstream
    requestFields: {
      auth: auth.kind,
      ...(knownModels === undefined ? {} : { knownModels: [...knownModels] }),
    },
    endpointOf: bedrockEndpointOf,
    createHandler: () => new LazyBedrockHandler({ auth: auth.kind, knownModels }),
    describes: `bedrock ${describesSetting(region)} (${aws.label})`,
    auth: aws.label,
  });
  return recorded(driver, "BedrockDriver", options, BEDROCK_DRIVER_KEYS);
}

/** Embeddings on Amazon Bedrock: Titan Text Embeddings, Cohere Embed and Amazon Nova's, by `InvokeModel`. */
export function BedrockEmbeddingsDriver(
  options: BedrockEmbeddingsDriverOptions,
): EmbeddingsModelDriver {
  const { region, auth = AwsAuth.iam(), baseUrl, headers, maxBatchSize, knownModels } = options;
  const normalize = options.normalize ?? true;
  const { aws, settings } = connectionSettings({ region, auth, baseUrl, headers });
  const driver = defineModelDriver<ModelKind.Embeddings>({
    kind: ModelKind.Embeddings,
    dialect: "bedrock-embeddings",
    settings,
    requestFields: {
      auth: auth.kind,
      normalize,
      ...(maxBatchSize === undefined ? {} : { maxBatchSize }),
    },
    ...(knownModels === undefined ? {} : { knownModels: Object.freeze([...knownModels]) }),
    endpointOf: bedrockEndpointOf,
    createHandler: () =>
      new LazyBedrockEmbeddingsHandler({ auth: auth.kind, knownModels }, knownModels, normalize),
    describes: `bedrock-embeddings ${describesSetting(region)} (${aws.label})`,
    auth: aws.label,
  });
  return recorded(driver, "BedrockEmbeddingsDriver", options, BEDROCK_EMBEDDINGS_DRIVER_KEYS);
}
