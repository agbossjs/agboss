import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { GeminiChatModel } from "./gemini-chat-model.js";
import { geminiCapabilitiesOf } from "./gemini-capabilities.js";
import { GeminiTransport, type GeminiAuth } from "./gemini-transport.js";
import { serviceAccountOf } from "./vertex-credentials.js";
import { DEFAULT_TOKEN_URL, VertexTokenSource } from "./vertex-jwt-auth.js";

/** The two ways to reach Gemini: AI Studio with an API key, Vertex AI with a service account. */
export type GeminiFlavour = "ai-studio" | "vertex";

/** The API key as the header AI Studio reads; a key is not renewed. */
function keyAuth(connection: ProviderConnection): GeminiAuth {
  return {
    headers: () => {
      if (connection.apiKey === undefined)
        throw new ConfigError.ModelProvider({
          message: `${connection.provider}: GeminiDriver has no API key (its secret is not set)`,
        });
      return Promise.resolve({
        headers: { "x-goog-api-key": connection.apiKey },
        credential: connection.apiKey,
      });
    },
  };
}

/** The token endpoint: the driver's `tokenUrl`, else the key's `token_uri`, else Google's. Always https. */
function tokenUrlOf(given: string | undefined, fromKey: string | undefined): string {
  const url = given ?? fromKey ?? DEFAULT_TOKEN_URL;
  let secure = false;
  try {
    secure = new URL(url).protocol === "https:";
  } catch {
    secure = false;
  }
  if (!secure)
    throw new ConfigError.ModelProvider({
      message: "VertexGeminiDriver: the token endpoint must be an https URL",
    });
  return url;
}

/** A service account's OAuth2 access token as the bearer of every request, renewed when the API refuses it. */
function bearerAuth(connection: ProviderConnection): GeminiAuth {
  const account = serviceAccountOf(connection.apiKey ?? "");
  const source = new VertexTokenSource(account, {
    tokenUrl: tokenUrlOf(connection.parameters?.tokenUrl, account.tokenUri),
    fetch: connection.fetch,
    clock: connection.clock,
  });
  return {
    headers: async () => {
      const token = await source.token();
      return { headers: { authorization: `Bearer ${token}` }, credential: token };
    },
    refused: (token) => {
      source.rejected(token);
    },
  };
}

/**
 * What speaks Gemini over a connection (#1518): AI Studio's (`GeminiDriver`) or Vertex AI's
 * (`VertexGeminiDriver`) — one wire, two ways to authenticate. Its capabilities are those of the model's
 * name, known with no network; a Vertex service-account key is read and made to sign when they are asked,
 * so a malformed key fails `agboss gate check --models` and the start, not the first call.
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
    if (this.flavour === "vertex" && connection.apiKey !== undefined)
      serviceAccountOf(connection.apiKey);
    return Promise.resolve(geminiCapabilitiesOf(model));
  }

  /** One transport per connection, so one token source: concurrent calls share one exchange. */
  #transportOf(connection: ProviderConnection): GeminiTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = new GeminiTransport({
      baseUrl: connection.baseUrl,
      fetch: connection.fetch,
      headers: connection.headers,
      auth: this.flavour === "vertex" ? bearerAuth(connection) : keyAuth(connection),
    });
    this.#transports.set(connection, made);
    return made;
  }
}
