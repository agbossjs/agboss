import { EntraTokenSource, type ResolvedEntra } from "../../cloud/azure-entra-auth.js";
import type { BaseChatModel } from "../../langchain-adapter/models.js";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { azureCapabilitiesOf, type AzureEndpointMode } from "./azure-capabilities.js";
import { AzureChatModel } from "./azure-chat-model.js";
import { AzureTransport } from "./azure-transport.js";
import { deploymentOf } from "./azure-url.js";

/** What an Azure driver tells its handler. */
export interface AzureProtocol {
  readonly auth: "api-key" | "entra-id";
  readonly mode: AzureEndpointMode;
  readonly apiVersion: string;
  readonly knownModels?: readonly string[] | undefined;
}

/** The Entra settings of a connection, read. */
function entraOf(connection: ProviderConnection): ResolvedEntra {
  const { parameters = {}, secrets = {} } = connection;
  return {
    clientId: parameters.clientId,
    tenantId: parameters.tenantId,
    scope: parameters.scope,
    authorityHost: parameters.authorityHost,
    clientSecret: secrets.clientSecret,
  };
}

/** The transport of a connection: one token source per connection, so concurrent calls share one exchange. */
export function transportOf(
  protocol: AzureProtocol,
  connection: ProviderConnection,
): AzureTransport {
  const entra =
    protocol.auth === "entra-id"
      ? new EntraTokenSource({
          entra: entraOf(connection),
          environment: connection.environment ?? {},
          fetch: connection.fetch,
          clock: connection.clock,
        })
      : undefined;
  return new AzureTransport({
    fetch: connection.fetch,
    apiKey: protocol.auth === "api-key" ? connection.apiKey : undefined,
    entra,
    headers: connection.headers,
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
        endpoint: connection.baseUrl,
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
