import { ConfigError } from "../../core/error-families/config-errors.js";
import { recordOptionKeys, type OptionKeys } from "../../components/option-keys.js";
import {
  GEMINI_DRIVER_KEYS,
  VERTEX_GEMINI_DRIVER_KEYS,
} from "../../components/option-lists/gemini.js";
import type { SecretRef } from "../../environments/env-ref.js";
import {
  defineModelDriver,
  type ChatModelDriver,
  type DriverHeaders,
  type TextSetting,
} from "../model-driver.js";
import { ModelKind } from "../model-kind.js";
import { LazyGeminiHandler } from "./gemini-lazy.js";

/** Gemini on Google AI Studio, the default of `GeminiDriver`. */
export const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta";

/** What `GeminiDriver` takes: the API key, and where the API is when it is not Google's. */
export interface GeminiDriverOptions {
  readonly apiKey: SecretRef;
  /** Default `https://generativelanguage.googleapis.com/v1beta`; a proxy or a stub otherwise. */
  readonly baseUrl?: TextSetting;
  readonly headers?: DriverHeaders;
}

/** What `VertexGeminiDriver` takes: the project and region, and the service-account key. */
export interface VertexGeminiDriverOptions {
  /** The Google Cloud project that is billed. */
  readonly project: TextSetting;
  /** The region (`us-central1`), or `global`. */
  readonly location: TextSetting;
  /** The service-account key (its JSON) held in a secret; never read from the machine's own credentials. */
  readonly credentials: SecretRef;
  /** The OAuth2 token endpoint; default the key's own `token_uri`, else Google's. */
  readonly tokenUrl?: TextSetting;
  readonly headers?: DriverHeaders;
}

const describesSetting = (setting: TextSetting): string =>
  typeof setting === "string" ? setting : `$${setting.variable}`;

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** The text of a setting that is one URL segment: a value with a `/`, a `?` or a space would change the URL it is put in. */
function segmentOf(setting: string | undefined, name: string): string {
  if (setting === undefined || !SEGMENT.test(setting))
    throw new ConfigError.ModelProvider({
      message: `VertexGeminiDriver: ${name} is not a plain identifier`,
    });
  return setting;
}

/** The endpoint of Vertex AI's Gemini: regional, or the `global` one. */
export function vertexEndpointOf(parameters: Readonly<Record<string, string>>): string {
  const project = segmentOf(parameters.project, "project");
  const location = segmentOf(parameters.location, "location");
  const host =
    location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${location}/publishers/google`;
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

/** Gemini on Google AI Studio: the API key as `x-goog-api-key`, `generateContent` and its stream. */
export function GeminiDriver(options: GeminiDriverOptions): ChatModelDriver {
  const { apiKey, baseUrl = GEMINI_API_URL, headers } = options;
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "gemini",
    settings: { baseUrl, apiKey, ...(headers === undefined ? {} : { headers }) },
    requestFields: {},
    createHandler: () => new LazyGeminiHandler("ai-studio"),
    describes: `gemini ${describesSetting(baseUrl)}`,
  });
  return recorded(driver, "GeminiDriver", options, GEMINI_DRIVER_KEYS);
}

/** Gemini on Vertex AI: a service-account key exchanged for an OAuth2 token, signed with `node:crypto`. */
export function VertexGeminiDriver(options: VertexGeminiDriverOptions): ChatModelDriver {
  const { project, location, credentials, tokenUrl, headers } = options;
  const where = `${describesSetting(project)}/${describesSetting(location)}`;
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "vertex-gemini",
    // what the endpoint is made of, for what tells two drivers apart; the endpoint itself comes from the parameters
    settings: {
      baseUrl: `vertex-ai://${where}`,
      apiKey: credentials,
      ...(headers === undefined ? {} : { headers }),
      parameters: { project, location, ...(tokenUrl === undefined ? {} : { tokenUrl }) },
    },
    requestFields: {},
    endpointOf: vertexEndpointOf,
    createHandler: () => new LazyGeminiHandler("vertex"),
    describes: `vertex-gemini ${where}`,
  });
  return recorded(driver, "VertexGeminiDriver", options, VERTEX_GEMINI_DRIVER_KEYS);
}
