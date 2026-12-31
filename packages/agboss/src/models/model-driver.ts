import type { EnvRef, OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import type { ProviderHandler } from "./handler.js";
import type { ModelKind } from "./model-kind.js";

/**
 * A model driver (#1313): the value `@ModelProvider({ driver })` takes — what
 * `OpenAiCompatibleDriver({ baseUrl, apiKey })`, `OpenRouterDriver({ apiKey })` and
 * `DecisionsDriver({ baseUrl })` return. It carries the protocol (`kind`: chat or decisions), the
 * connection settings with their `env(…)` / `secret(…)` references still in them (read once, at
 * start); the handler that speaks the protocol is kept internally. Built only by `defineModelDriver`, so a literal
 * is not a driver.
 */

declare const driverBrand: unique symbol;

/** A setting that is a text, or an `env(…)` reference to one. */
export type TextSetting = string | EnvRef<string>;

/**
 * An address as `agboss describe` shows it: its scheme, host, port and path, which tell two endpoints apart, never its login, query or
 * fragment, which may hold a credential; an `env(…)` by its variable, and not at all a text that is
 * no web address or has an `@` in its path: an unescaped `/` in a login ends the host there, and the rest of the login reads as the path.
 */
export function shownAddressOf(address: TextSetting): string {
  if (typeof address !== "string") return `$${address.variable}`;
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.pathname.includes("@"))
    return "(invalid address)";
  return url.origin + (url.pathname === "/" ? "" : url.pathname);
}

/** The headers a driver adds to every request: a value is a text, an `env(…)` or a `secret(…)`. */
export type DriverHeaders = Readonly<Record<string, TextSetting | SecretRef | OptionalSecretRef>>;

/** The connection settings every driver takes. */
export interface DriverConnectionSettings {
  /** The server's base URL (`https://api.openai.com/v1`), a text or an `env(…)`. */
  readonly baseUrl: TextSetting;
  /** The key sent as `Authorization: Bearer …`; omit for a server without one (a local vLLM, Ollama). */
  readonly apiKey?: SecretRef | OptionalSecretRef;
  /** Headers added to every request (a gateway's tenant header, a proxy's token). */
  readonly headers?: DriverHeaders;
}

/** What a driver was given, as it is kept: the settings (never read as text) and what they are for. */
export interface ModelDriverSettings {
  readonly baseUrl: TextSetting;
  readonly apiKey?: SecretRef | OptionalSecretRef | undefined;
  readonly headers?: DriverHeaders | undefined;
  /**
   * Further settings the driver's protocol needs besides its endpoint and key (Vertex AI's project,
   * location and token URL), each a text or an `env(…)`, read once at start like the base URL.
   */
  readonly parameters?: Readonly<Record<string, TextSetting>> | undefined;
  /**
   * Secrets besides the one key (#1618: an AWS access key pair and its session token), each a
   * `secret(…)` read once at start; a missing required one fails the start, naming the variable. An
   * unset `secret.optional(…)` is left out.
   */
  readonly secrets?: Readonly<Record<string, SecretRef | OptionalSecretRef>> | undefined;
}

/** One model driver for the kind `TKind`. */
export interface ModelDriver<TKind extends ModelKind = ModelKind> {
  readonly [driverBrand]: true;
  /** Chat (`complete` / `chat`) or decisions (`decide`). */
  readonly kind: TKind;
  /** The protocol's name: `openai-compatible`, `openrouter`, `decisions`. */
  readonly dialect: string;
  /** Its connection settings; resolved with the process's variables when the application starts. */
  readonly settings: ModelDriverSettings;
  /**
   * Everything else the driver puts on the wire besides the connection: extra request fields, an
   * OpenRouter routing, a decisions endpoint path. Part of a provider's identity: two drivers that
   * differ here may send the call to different upstreams.
   */
  readonly requestFields: Readonly<Record<string, unknown>>;
  /** A line for `agboss describe`: where it points, never a secret. */
  readonly describes: string;
  /**
   * How a cloud driver authenticates (`aws-iam`, `aws-credentials`, `azure-entra-id`, …, #1618): a driver
   * that has one is described with its `describes` line beside its provider; one that has none is not.
   */
  readonly auth?: string;
  /**
   * The base URL a driver derives from its `settings.parameters` once they are read (Vertex AI's
   * regional endpoint); absent, `settings.baseUrl` is the endpoint.
   */
  readonly endpointOf?: (parameters: Readonly<Record<string, string>>) => string;
  /**
   * The models the driver's server serves (#1519: an embeddings driver's `knownModels`); absent, any model
   * is taken as given. A use of a model outside the list is served by no provider of this driver.
   */
  readonly knownModels?: readonly string[];
}

/** What a driver package gives `defineModelDriver`: the driver's fields and the handler that speaks the protocol. */
export type ModelDriverSpec<TKind extends ModelKind> = Omit<
  ModelDriver<TKind>,
  typeof driverBrand
> & {
  /**
   * Makes a handler. Each application that registers the driver's provider gets a handler of its
   * own: it holds the model list it fetched, which is that application's (its base URL and key),
   * never another's in the same process.
   */
  readonly createHandler: () => ProviderHandler;
};

const DRIVERS = new WeakSet<object>();
const HANDLER_FACTORIES = new WeakMap<object, () => ProviderHandler>();

/** A new handler that speaks a driver's protocol over a connection (internal: no public type names it). */
export const driverHandlerOf = (driver: ModelDriver): ProviderHandler => {
  const create = HANDLER_FACTORIES.get(driver);
  if (create === undefined) throw new TypeError("not a model driver");
  return create();
};

/** Makes a driver: what `OpenAiCompatibleDriver(…)` and the other drivers return. */
export function defineModelDriver<TKind extends ModelKind>(
  spec: ModelDriverSpec<TKind>,
): ModelDriver<TKind> {
  const { createHandler, ...fields } = spec;
  const driver = Object.freeze(fields) as ModelDriver<TKind>;
  DRIVERS.add(driver);
  HANDLER_FACTORIES.set(driver, createHandler);
  return driver;
}

/** Whether `value` was made by `defineModelDriver`. */
export const isModelDriver = (value: unknown): value is ModelDriver =>
  typeof value === "object" && value !== null && DRIVERS.has(value);

/** A chat driver. */
export type ChatModelDriver = ModelDriver<ModelKind.Chat>;
/** A decisions driver. */
export type DecisionsModelDriver = ModelDriver<ModelKind.Decisions>;
/** An embeddings driver (#1519): texts in, vectors out. */
export type EmbeddingsModelDriver = ModelDriver<ModelKind.Embeddings>;
