import { compareNames } from "../llm/canonical-order.js";
import type { DecisionQuestion } from "../llm/decisions.js";
import { createJevClient } from "../llm/jev-client.js";
import type { ModelCapabilities } from "./capabilities.js";
import type { ModelInputKind } from "./content.js";
import type { DriverDecisionRequest, ProviderConnection, ProviderHandler } from "./handler.js";

import {
  defineModelDriver,
  type ChatModelDriver,
  type DecisionsModelDriver,
  type DriverConnectionSettings,
  type TextSetting,
} from "./model-driver.js";
import { LazyProviderHandler } from "./lazy-chat-model.js";
import { ModelKind } from "./model-kind.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { OpenAiCompatibleProvider } from "./openai-compatible.provider.js";
import type { OpenRouterRouting } from "./openrouter-routing.js";
import { OpenRouterProvider, type OpenRouterFields } from "./openrouter.provider.js";
import type { SecretRef, OptionalSecretRef } from "../environments/env-ref.js";
import { recordOptionKeys, type OptionKeys } from "../components/option-keys.js";
import {
  ANTHROPIC_DRIVER_KEYS,
  DECISIONS_DRIVER_KEYS,
  OPENAI_COMPATIBLE_DRIVER_KEYS,
  OPENROUTER_DRIVER_KEYS,
} from "../components/option-lists/infrastructure.js";

/** OpenRouter's API, the default of `OpenRouterDriver`. */
export const OPENROUTER_API_URL = "https://openrouter.ai/api/v1";

/** What `OpenAiCompatibleDriver` takes: the connection, and fields added to every request body. */
export interface OpenAiCompatibleDriverOptions extends DriverConnectionSettings {
  /** Fields the server takes besides the OpenAI ones, sent with every request (`{ top_k: 40 }`). */
  readonly requestFields?: Readonly<Record<string, unknown>>;
}

/** What `OpenRouterDriver` takes: its key, and the routing OpenRouter offers on top of the OpenAI dialect. */
export interface OpenRouterDriverOptions {
  readonly apiKey: SecretRef | OptionalSecretRef;
  /** Default `https://openrouter.ai/api/v1`; a proxy or a stub otherwise. */
  readonly baseUrl?: TextSetting;
  readonly headers?: DriverConnectionSettings["headers"];
  /** The hosts and quantizations OpenRouter may route to (`provider: { only, ignore, … }`). */
  readonly routing?: OpenRouterRouting;
  /** OpenRouter's request transforms (`["middle-out"]`). */
  readonly transforms?: readonly string[];
}

/** Anthropic's API, the default of `AnthropicDriver`. */
export const ANTHROPIC_API_URL = "https://api.anthropic.com";

/** The API version `AnthropicDriver` sends unless told another. */
export const ANTHROPIC_API_VERSION = "2023-06-01";

/** What `AnthropicDriver` takes: its key, and the protocol fields of Anthropic's own API. */
export interface AnthropicDriverOptions {
  readonly apiKey: SecretRef;
  /** Default `https://api.anthropic.com`; a proxy or a stub otherwise. */
  readonly baseUrl?: TextSetting;
  /** The `anthropic-version` header; default `2023-06-01`. */
  readonly anthropicVersion?: string;
  /** The `anthropic-beta` features every request asks for. */
  readonly betas?: readonly string[];
  readonly headers?: DriverConnectionSettings["headers"];
}

/** What `DecisionsDriver` takes: the gateway, its endpoint and the models it serves. */
export interface DecisionsDriverOptions extends DriverConnectionSettings {
  /** The endpoint under the base URL; default `/alpha/decisions`. */
  readonly path?: string;
  /**
   * The decision models the gateway serves; a model outside the list fails `agboss gate check --models`
   * (`model.unknown-model`). Omit: any model is taken as given, text in and out.
   */
  readonly knownModels?: readonly string[];
}

/** An OpenAI-compatible server under a driver's connection: no OpenRouter-only header, the driver's own. */
class OpenAiCompatibleHandler extends OpenAiCompatibleProvider<Readonly<Record<string, unknown>>> {
  override readonly requestFields: Readonly<Record<string, unknown>>;

  constructor(requestFields: Readonly<Record<string, unknown>>) {
    super();
    this.requestFields = requestFields;
  }

  protected override headersOf(connection: ProviderConnection): Readonly<Record<string, string>> {
    return { ...connection.headers };
  }
}

/** OpenRouter under a driver's connection: its dialect and its `X-Title`, then the driver's headers. */
class OpenRouterHandler extends OpenRouterProvider {
  override readonly requestFields: OpenRouterFields;

  constructor(requestFields: OpenRouterFields) {
    super();
    this.requestFields = requestFields;
  }

  protected override headersOf(connection: ProviderConnection): Readonly<Record<string, string>> {
    return { "X-Title": "AGBoss", ...connection.headers };
  }
}

/** A decisions gateway: `decide` over the driver's endpoint, choice options sorted by name. */
class DecisionsHandler implements ProviderHandler {
  constructor(
    private readonly path: string | undefined,
    private readonly knownModels: readonly string[] | undefined,
  ) {}

  decide({ connection, ...decision }: DriverDecisionRequest): Promise<unknown> {
    const questions = Object.fromEntries(
      Object.entries(decision.questions).map(([id, question]) => [id, sortedOptions(question)]),
    );
    const client = createJevClient(
      {
        apiKey: connection.apiKey,
        baseUrl: connection.baseUrl,
        path: this.path,
        headers: connection.headers,
      },
      connection.fetch,
    );
    return client({ ...decision, questions });
  }

  capabilities(model: string): Promise<ModelCapabilities | undefined> {
    if (this.knownModels !== undefined && !this.knownModels.includes(model))
      return Promise.resolve(undefined);
    return Promise.resolve({ model, inputs: decisionInputsOf(model) });
  }
}

/** A choice question's options sorted by name; yes/no and score questions as asked (a scale is ordered). */
function sortedOptions(question: DecisionQuestion): DecisionQuestion {
  if (question.type !== "choice") return question;
  const criteria = Object.entries(question.criteria).sort(([a], [b]) => compareNames(a, b));
  return { ...question, criteria: Object.fromEntries(criteria) };
}

/** Decision models that read images besides text: Luna, pplx-decider, Clef. */
const IMAGE_DECISION_MODEL =
  /^(?:openai\/gpt-6-luna-decisions$|perplexity\/pplx-decider|cloudflare\/clef)/;

const decisionInputsOf = (model: string): readonly ModelInputKind[] =>
  IMAGE_DECISION_MODEL.test(model) ? ["text", "image"] : ["text"];

/**
 * The driver with the keys it was given that its factory does not take recorded on it (bughunt
 * 2026-11-25 #5): `[decorator.unknown-option]` reports them at assembly under the provider that uses it.
 */
function recorded<T extends object>(
  driver: T,
  factory: string,
  options: unknown,
  allow: OptionKeys,
): T {
  recordOptionKeys(driver, factory, options, allow);
  return driver;
}

/** The connection settings a driver keeps: the known ones only, an unset one left out. */
const connectionOf = (
  baseUrl: TextSetting,
  given: Pick<DriverConnectionSettings, "apiKey" | "headers">,
): DriverConnectionSettings => ({
  baseUrl,
  ...(given.apiKey === undefined ? {} : { apiKey: given.apiKey }),
  ...(given.headers === undefined ? {} : { headers: given.headers }),
});

const describesUrl = (baseUrl: TextSetting): string =>
  typeof baseUrl === "string" ? baseUrl : `$${baseUrl.variable}`;

/**
 * Any OpenAI-compatible chat server — OpenAI, LiteLLM, vLLM, Ollama, Groq, DeepSeek, Together: the
 * Chat Completions API and `GET /models`, nothing OpenRouter-only on the wire.
 */
export function OpenAiCompatibleDriver(options: OpenAiCompatibleDriverOptions): ChatModelDriver {
  const { requestFields = {}, baseUrl, apiKey, headers } = options;
  const settings = connectionOf(baseUrl, { apiKey, headers });
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "openai-compatible",
    settings,
    requestFields,
    createHandler: () => new OpenAiCompatibleHandler(requestFields),
    describes: `openai-compatible ${describesUrl(baseUrl)}`,
  });
  return recorded(driver, "OpenAiCompatibleDriver", options, OPENAI_COMPATIBLE_DRIVER_KEYS);
}

/** OpenRouter as a dialect: its reasoning and caching fields, the cost in every answer, host routing. */
export function OpenRouterDriver(options: OpenRouterDriverOptions): ChatModelDriver {
  const { routing, transforms, baseUrl = OPENROUTER_API_URL, apiKey, headers } = options;
  const requestFields: OpenRouterFields = {
    ...(routing === undefined ? {} : { provider: routing }),
    ...(transforms === undefined ? {} : { transforms }),
  };
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "openrouter",
    settings: connectionOf(baseUrl, { apiKey, headers }),
    requestFields: { ...requestFields },
    createHandler: () => new OpenRouterHandler(requestFields),
    describes: `openrouter ${describesUrl(baseUrl)}`,
  });
  return recorded(driver, "OpenRouterDriver", options, OPENROUTER_DRIVER_KEYS);
}

/** A gateway of decision models: choice, yes/no and score questions answered with calibrated confidence. */
export function DecisionsDriver(options: DecisionsDriverOptions): DecisionsModelDriver {
  const { path, knownModels, baseUrl, apiKey, headers } = options;
  const driver = defineModelDriver<ModelKind.Decisions>({
    kind: ModelKind.Decisions,
    dialect: "decisions",
    settings: connectionOf(baseUrl, { apiKey, headers }),
    requestFields: { ...(path === undefined ? {} : { path }) },
    createHandler: () => new DecisionsHandler(path, knownModels),
    describes: `decisions ${describesUrl(baseUrl)}`,
  });
  return recorded(driver, "DecisionsDriver", options, DECISIONS_DRIVER_KEYS);
}

/**
 * Anthropic's own API, with no SDK: `POST /v1/messages` and `GET /v1/models`. What the OpenAI-compatible
 * shims lose it keeps — `cache_control` breakpoints, `thinking` blocks with their signatures, native
 * image and PDF blocks — and `usage` is counted with the cached tokens in (`inputTokens`).
 */
export function AnthropicDriver(options: AnthropicDriverOptions): ChatModelDriver {
  const { baseUrl = ANTHROPIC_API_URL, apiKey, headers, betas = [] } = options;
  const anthropicVersion = options.anthropicVersion ?? ANTHROPIC_API_VERSION;
  const driver = defineModelDriver<ModelKind.Chat>({
    kind: ModelKind.Chat,
    dialect: "anthropic",
    settings: connectionOf(baseUrl, { apiKey, headers }),
    // part of the provider's identity: another version or beta may behave as another upstream
    requestFields: { anthropicVersion, ...(betas.length === 0 ? {} : { betas: [...betas] }) },
    createHandler: () =>
      new LazyProviderHandler(async () => {
        const { AnthropicHandler } = await lazyLoad(import("./anthropic/anthropic-handler.js"));
        return new AnthropicHandler({ anthropicVersion, betas: [...betas] });
      }),
    describes: `anthropic ${describesUrl(baseUrl)}`,
  });
  return recorded(driver, "AnthropicDriver", options, ANTHROPIC_DRIVER_KEYS);
}
export {
  GeminiDriver,
  VertexGeminiDriver,
  type GeminiDriverOptions,
  type VertexGeminiDriverOptions,
} from "./gemini/gemini-drivers.js";
