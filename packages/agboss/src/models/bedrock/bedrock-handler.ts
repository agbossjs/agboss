import { credentialSourceOf, regionOf } from "./bedrock-connection.js";
import type { AwsAuth } from "../../cloud/auth-descriptors.js";
import { secureEndpointOf } from "../../cloud/secure-endpoint.js";
import type { BaseChatModel } from "../../langchain-adapter/models.js";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { bedrockCapabilitiesOf } from "./bedrock-capabilities.js";
import { BedrockChatModel } from "./bedrock-chat-model.js";
import { BedrockTransport } from "./bedrock-transport.js";

/** What a Bedrock driver tells its handler. */
export interface BedrockProtocol {
  /** How the driver authenticates: the descriptor, with its timeouts (`AwsAuth.iam({ metadataTimeout, exchangeTimeout })`). */
  readonly auth: AwsAuth;
  /** `auth` was left out of the driver (review 0.1.4 M-5): no credentials anywhere is then a configuration error. */
  readonly authDefaulted?: boolean | undefined;
  readonly knownModels?: readonly string[] | undefined;
}

/** The transport of a connection: one credential source per connection, so concurrent calls share one renewal. */
export function transportOf(
  protocol: BedrockProtocol,
  connection: ProviderConnection,
): BedrockTransport {
  return new BedrockTransport({
    baseUrl: secureEndpointOf(connection.baseUrl, `${connection.provider}: baseUrl`).href,
    region: regionOf(connection),
    fetch: connection.fetch,
    source: credentialSourceOf(protocol, connection),
    // read for each request: a rotated header is the next one's (#1619)
    get headers() {
      return connection.headers;
    },
    secretValues: connection.secretValues,
    clock: connection.clock,
  });
}

/** The guardrail of a connection, when its driver names one. */
function guardrailOf(connection: ProviderConnection) {
  const { guardrailIdentifier, guardrailVersion } = connection.parameters ?? {};
  return guardrailIdentifier === undefined || guardrailVersion === undefined
    ? undefined
    : { guardrailIdentifier, guardrailVersion };
}

/**
 * What speaks Converse over a connection (#1618): the chat model for a call, and the capabilities of a
 * model from its id with no network call. A handler makes one transport per connection, so the models of one
 * provider share one credential source and renew the keys once.
 */
export class BedrockHandler implements ProviderHandler {
  readonly #transports = new WeakMap<ProviderConnection, BedrockTransport>();

  constructor(private readonly protocol: BedrockProtocol) {}

  chat(request: ChatRequest): BaseChatModel {
    const { settings, reasoning, promptCaching, connection } = request;
    const guardrail = guardrailOf(connection);
    return new BedrockChatModel({
      settings,
      reasoning,
      promptCaching,
      connection,
      transport: this.#transportOf(connection),
      guardrail,
    });
  }

  capabilities(model: string): Promise<ModelCapabilities | undefined> {
    return Promise.resolve(bedrockCapabilitiesOf(model, this.protocol.knownModels));
  }

  #transportOf(connection: ProviderConnection): BedrockTransport {
    const known = this.#transports.get(connection);
    if (known !== undefined) return known;
    const made = transportOf(this.protocol, connection);
    this.#transports.set(connection, made);
    return made;
  }
}
