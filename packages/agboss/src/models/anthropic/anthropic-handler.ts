import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { AnthropicChatModel } from "./anthropic-chat-model.js";
import { capabilitiesOf, ModelList } from "./anthropic-models.js";

/** The protocol fields of an `AnthropicDriver`: what goes in the headers of every request. */
export interface AnthropicProtocol {
  readonly anthropicVersion: string;
  readonly betas: readonly string[];
}

/** What a driver's handler speaks to the Anthropic API (internal; the public form is `AnthropicDriver`). */
export class AnthropicHandler implements ProviderHandler {
  readonly #models: ModelList;

  constructor(private readonly protocol: AnthropicProtocol) {
    this.#models = new ModelList(protocol.anthropicVersion);
  }

  chat(request: ChatRequest): BaseChatModel {
    const { settings, reasoning, promptCaching, connection } = request;
    return new AnthropicChatModel({
      settings,
      reasoning,
      promptCaching,
      connection,
      ...this.protocol,
    });
  }

  async capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    const entry = await this.#models.entryOf(model, connection);
    return entry === undefined ? undefined : capabilitiesOf(entry);
  }
}
