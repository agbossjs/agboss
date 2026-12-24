import type { CallbackManagerForLLMRun } from "../../langchain-adapter/runnables.js";
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
  type BindToolsInput,
  type LangSmithParams,
  type ChatGenerationChunk,
  type ChatResult,
} from "../../langchain-adapter/models.js";
import type { BaseMessage } from "../../langchain-adapter/messages.js";
import type { ResolvedModelSettings } from "../../config/types.js";
import { EventStreamError } from "../calls/event-stream-guard.js";
import { wireTemperatureOf } from "../sampling.js";
import type { ProviderConnection } from "../handler.js";
import type { PromptCaching } from "../prompt-caching.js";
import type { Reasoning } from "../reasoning.js";
import { eventsOf } from "../anthropic/anthropic-sse.js";
import { ModelProviderInputError, unsupportedInputOf } from "../transport/input-error.js";
import { withPartialSpend } from "../transport/stream-partial.js";
import { textWithin } from "../../cloud/bounded-body.js";
import { answeredChat } from "../transport/answered-chat.js";
import { MOST_ANSWER_BYTES } from "./azure-errors.js";
import { messageOfResponse, spentOfResponse } from "./azure-response.js";
import { CompletionAssembly } from "./azure-stream.js";
import type { AzureTransport } from "./azure-transport.js";
import { azureRequestOf, type AzureRoute } from "./azure-url.js";
import { chatBodyOf, type ToolBinding } from "./azure-wire.js";

/** What an Azure chat model is made of. */
export interface AzureChatParts {
  readonly settings: ResolvedModelSettings;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly connection: ProviderConnection;
  readonly transport: AzureTransport;
  readonly route: AzureRoute;
}

/** The call options of a bound model. */
export interface AzureCallOptions extends BaseChatModelCallOptions {
  parallel_tool_calls?: boolean;
}

/** The input tokens of a request, estimated: one per three characters of its text, no bytes of media. */
const estimatedInputOf = (body: string): number =>
  Math.ceil(body.replace(/"(?:data|file_data|url)":"data:[^"]*"/g, '""').length / 3);

/**
 * The chat model of the native Azure OpenAI driver: `POST …/chat/completions` — JSON or server-sent
 * events — over the provider's connection, with no OpenAI or Azure SDK, whatever the endpoint's mode.
 * A `BaseChatModel`, so everything above it (PII, answer tools, traces, budgets, the ledger, the snapshot
 * guard) works as for any other provider.
 */
export class AzureChatModel extends BaseChatModel<AzureCallOptions> {
  constructor(
    private readonly parts: AzureChatParts,
    private readonly tools: readonly BindToolsInput[] = [],
    private readonly binding: ToolBinding = {},
  ) {
    super({});
  }

  _llmType(): string {
    return "azure-openai";
  }

  override bindTools(
    tools: BindToolsInput[],
    binding: Partial<AzureCallOptions> = {},
  ): AzureChatModel {
    return new AzureChatModel(this.parts, tools, {
      tool_choice: binding.tool_choice,
      parallel_tool_calls: binding.parallel_tool_calls,
    });
  }

  override getLsParams(options: this["ParsedCallOptions"]): LangSmithParams {
    const { settings, connection, reasoning } = this.parts;
    return {
      ...super.getLsParams(options),
      ls_provider: connection.provider,
      ls_model_name: settings.model,
      ls_temperature: wireTemperatureOf("azure-openai", settings, reasoning),
      ls_max_tokens: settings.maxTokens,
    };
  }

  /** The request (an input the model cannot take is refused here, never sent): its URL and body. */
  #requestOf(
    messages: readonly BaseMessage[],
    options: this["ParsedCallOptions"],
    stream: boolean,
  ): { url: string; body: string } {
    const { settings, connection, reasoning, promptCaching, route } = this.parts;
    const { url, model } = azureRequestOf(route, "chat/completions");
    try {
      const body = chatBodyOf({
        provider: connection.provider,
        model: settings.model,
        bodyModel: model,
        mode: route.mode,
        maxTokens: settings.maxTokens,
        temperature: settings.temperature,
        reasoning,
        promptCaching,
        messages,
        tools: this.tools,
        binding: {
          tool_choice: options.tool_choice ?? this.binding.tool_choice,
          parallel_tool_calls: options.parallel_tool_calls ?? this.binding.parallel_tool_calls,
        },
        stream,
      });
      return { url, body: JSON.stringify(body) };
    } catch (error) {
      if (error instanceof ModelProviderInputError)
        throw unsupportedInputOf(error, { provider: connection.provider, model: settings.model });
      throw error;
    }
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const { url, body } = this.#requestOf(messages, options, false);
    const response = await this.parts.transport.post(url, body, options.signal);
    const { provider } = this.parts.connection;
    return answeredChat({
      response,
      input: estimatedInputOf(body),
      text: () => textWithin(response, MOST_ANSWER_BYTES, "Azure OpenAI's completion"),
      spentOf: (answer) => spentOfResponse(answer, provider),
      read: async (answer) => {
        const { message } = messageOfResponse(answer, provider);
        if (message.text !== "") await runManager?.handleLLMNewToken(message.text);
        return { generations: [{ text: message.text, message }] };
      },
    });
  }

  /** The streamed call: each chunk as its event comes; a stream that fails mid-way carries what it had used (#1399). */
  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const { url, body } = this.#requestOf(messages, options, true);
    const assembly = new CompletionAssembly(this.parts.connection.provider, estimatedInputOf(body));
    try {
      const response = await this.parts.transport.post(url, body, options.signal);
      for await (const event of eventsOf(response)) {
        const chunk = assembly.handle(event);
        if (chunk === undefined) continue;
        if (chunk.text !== "")
          await runManager?.handleLLMNewToken(
            chunk.text,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              chunk,
            },
          );
        yield chunk;
      }
      if (!assembly.done) throw new EventStreamError("the stream ended before its usage");
    } catch (error) {
      const { spent } = assembly;
      throw spent === undefined ? error : withPartialSpend(error, spent);
    }
  }
}
