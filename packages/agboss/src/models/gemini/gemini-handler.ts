import type { BaseChatModel } from "../../langchain-adapter/models.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { GeminiChatModel } from "./gemini-chat-model.js";
import { geminiCapabilitiesOf } from "./gemini-capabilities.js";
import { GeminiTransport, type GeminiAuth } from "./gemini-transport.js";
import { serviceAccountOf } from "./vertex-credentials.js";
import { DEFAULT_TOKEN_URL, VertexTokenSource } from "./vertex-jwt-auth.js";

/** How a connection is made to speak to Gemini: what authenticates a request, and what a start checks of the connection. */
export interface GeminiFlavour {
  readonly authOf: (connection: ProviderConnection) => GeminiAuth;
  readonly check: (connection: ProviderConnection) => void;
}

/** The secret of a connection, or a refusal that names the driver that has none. */
function secretOf(connection: ProviderConnection, driver: string, what: string): string {
  if (connection.apiKey === undefined)
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: ${driver} has no ${what} (its secret is not set)`,
    });
  return connection.apiKey;
}

/** The API key as the header AI Studio reads; a key is not renewed. */
function keyAuth(connection: ProviderConnection): GeminiAuth {
  return {
    headers: () => {
      const credential = secretOf(connection, "GeminiDriver", "API key");
      return Promise.resolve({ headers: { "x-goog-api-key": credential }, credential });
    },
    keyRefused: (credential) => connection.credentialRefused?.(credential),
  };
}

/** The token endpoint: the driver's `tokenUrl`, else the key's `token_uri`, else Google's. Always https. */
function tokenUrlOf(given: string | undefined, fromKey: string | undefined): string {
  const url = given ?? fromKey ?? DEFAULT_TOKEN_URL;
  if (!URL.canParse(url) || new URL(url).protocol !== "https:")
    throw new ConfigError.ModelProvider({
      message: "VertexGeminiDriver: the token endpoint must be an https URL",
    });
  return url;
}

/** A service account's OAuth2 access token as the bearer of every request, renewed when the API refuses it. */
function bearerAuth(connection: ProviderConnection): GeminiAuth {
  const keyOf = (): string => secretOf(connection, "VertexGeminiDriver", "service-account key");
  const sourceOf = (key: string): { readonly key: string; readonly source: VertexTokenSource } => {
    const account = serviceAccountOf(key);
    const source = new VertexTokenSource(account, {
      tokenUrl: tokenUrlOf(connection.parameters?.tokenUrl, account.tokenUri),
      fetch: connection.fetch,
      clock: connection.clock,
      keyRefused: () => connection.credentialRefused?.(key),
    });
    return { key, source };
  };
  let held = sourceOf(keyOf());
  return {
    headers: async () => {
      // a rotated key signs the next exchange (#1619): the token of the old one ends with it
      const key = keyOf();
      if (key !== held.key) held = sourceOf(key);
      const token = await held.source.token();
      return { headers: { authorization: `Bearer ${token}` }, credential: token };
    },
    refused: (token) => {
      held.source.rejected(token);
    },
  };
}

/** AI Studio: an API key in a header. */
export const AI_STUDIO: GeminiFlavour = { authOf: keyAuth, check: () => undefined };

/** Vertex AI: a service-account key, read and made to sign when the connection is checked. */
export const VERTEX: GeminiFlavour = {
  authOf: bearerAuth,
  check: (connection) => {
    if (connection.apiKey !== undefined) serviceAccountOf(connection.apiKey);
  },
};

/**
 * What speaks Gemini over a connection (#1518): AI Studio's (`GeminiDriver`) or Vertex AI's
 * (`VertexGeminiDriver`) — one wire, two ways to authenticate. Its capabilities are those of the model's
 * name, known with no network; a Vertex service-account key is read when they are asked, so a malformed
 * key fails `agboss gate check --models` and the start, not the first call.
 */
export class GeminiHandler implements ProviderHandler {
  readonly #transports = new WeakMap<ProviderConnection, GeminiTransport>();

  constructor(private readonly flavour: GeminiFlavour) {}

  chat(request: ChatRequest): BaseChatModel {
    return new GeminiChatModel({ request, transport: this.#transportOf(request.connection) });
  }

  capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    this.flavour.check(connection);
    return Promise.resolve(geminiCapabilitiesOf(model));
  }

  /** One transport per connection, so one token source: concurrent calls share one exchange. */
  #transportOf(connection: ProviderConnection): GeminiTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = new GeminiTransport({
      baseUrl: connection.baseUrl,
      fetch: connection.fetch,
      // read for each request: a rotated header is the next one's (#1619)
      get headers() {
        return connection.headers;
      },
      auth: this.flavour.authOf(connection),
    });
    this.#transports.set(connection, made);
    return made;
  }
}
