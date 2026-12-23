import type { AzureAuth } from "../../cloud/auth-descriptors.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { EntraTokenSource, type ResolvedEntra } from "../../cloud/azure-entra-auth.js";
import { headerValueOf } from "../../cloud/credential-fetch.js";
import type { BaseChatModel } from "../../langchain-adapter/models.js";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { azureCapabilitiesOf, type AzureEndpointMode } from "./azure-capabilities.js";
import { AzureChatModel } from "./azure-chat-model.js";
import { AzureTransport } from "./azure-transport.js";
import { connectionEndpointOf, deploymentOf } from "./azure-url.js";

/** What an Azure driver tells its handler. */
export interface AzureProtocol {
  /** How the driver authenticates: the descriptor, with its timeouts (`AzureAuth.entraId({ metadataTimeout, exchangeTimeout })`). */
  readonly auth: AzureAuth;
  readonly mode: AzureEndpointMode;
  readonly apiVersion: string;
  readonly knownModels?: readonly string[] | undefined;
}

/** The Entra settings of a connection, read, with the descriptor's timeouts. */
function entraOf(
  auth: Extract<AzureAuth, { kind: "entra-id" }>,
  connection: ProviderConnection,
): ResolvedEntra {
  const { parameters = {} } = connection;
  return {
    metadataTimeout: auth.metadataTimeout,
    exchangeTimeout: auth.exchangeTimeout,
    clientId: parameters.clientId,
    tenantId: parameters.tenantId,
    scope: parameters.scope,
    authorityHost: parameters.authorityHost,
    // read at each exchange: a rotated one is the next exchange's (#1619)
    get clientSecret() {
      return connection.secrets?.clientSecret;
    },
  };
}

/** The key of `AzureAuth.apiKey`: missing is said so, and one a header cannot carry is refused by name. */
function apiKeyOf(connection: ProviderConnection): string {
  if (connection.apiKey === undefined)
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: AzureAuth.apiKey is not set (its secret was not read)`,
    });
  return headerValueOf(connection.apiKey, "AzureAuth.apiKey");
}

/** The transport of a connection: one token source per connection, so concurrent calls share one exchange. */
export function transportOf(
  protocol: AzureProtocol,
  connection: ProviderConnection,
): AzureTransport {
  const { auth } = protocol;
  // the endpoint is checked where the route is built (connectionEndpointOf): every request is sent to that route
  const entra =
    auth.kind === "entra-id"
      ? new EntraTokenSource({
          entra: entraOf(auth, connection),
          environment: connection.environment ?? {},
          // the raw transport: token requests have their own timeouts, never the model's retries or breaker
          fetch: connection.send,
          clock: connection.clock,
        })
      : undefined;
  const keyOf = (): string | undefined =>
    auth.kind === "api-key" ? apiKeyOf(connection) : undefined;
  // a key that is missing or no header's is refused as the model is made
  keyOf();
  return new AzureTransport({
    fetch: connection.fetch,
    // read for each request: a rotated key or header is the next one's (#1619)
    get apiKey() {
      return keyOf();
    },
    entra,
    get headers() {
      return connection.headers;
    },
  });
}

/**
 * What speaks Azure OpenAI over a connection (#1618): the chat model for a call, and the capabilities of a
 * model from its canonical name with no network call — the deployment a model is mapped to changes nothing
 * the check decides.
 */
export class AzureHandler implements ProviderHandler {
  readonly #transports = new WeakMap<ProviderConnection, AzureTransport>();

  constructor(private readonly protocol: AzureProtocol) {}

  chat(request: ChatRequest): BaseChatModel {
    const { settings, reasoning, promptCaching, connection } = request;
    return new AzureChatModel({
      settings,
      reasoning,
      promptCaching,
      connection,
      transport: this.#transportOf(connection),
      route: {
        mode: this.protocol.mode,
        apiVersion: this.protocol.apiVersion,
        endpoint: connectionEndpointOf(connection),
        deployment: deploymentOf(settings.model, connection.parameters),
      },
    });
  }

  capabilities(model: string): Promise<ModelCapabilities | undefined> {
    return Promise.resolve(
      azureCapabilitiesOf(model, this.protocol.mode, this.protocol.knownModels),
    );
  }

  #transportOf(connection: ProviderConnection): AzureTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = transportOf(this.protocol, connection);
    this.#transports.set(connection, made);
    return made;
  }
}
