import { temperatureOf, wireTemperatureOf } from "../sampling.js";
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
import type { ProviderConnection } from "../handler.js";
import type { PromptCaching } from "../prompt-caching.js";
import type { Reasoning } from "../reasoning.js";
import { ModelProviderInputError, unsupportedInputOf } from "../transport/input-error.js";
import { answeredChat, estimatedTokensOfJson } from "../transport/answered-chat.js";
import { withPartialSpend } from "../transport/stream-partial.js";
import { errorOfResponse } from "./anthropic-errors.js";
import { messageOfResponse, spentOfResponse } from "./anthropic-response.js";
import { eventsOf } from "./anthropic-sse.js";
import { MessageAssembly } from "./anthropic-stream.js";
import type { ToolBinding } from "./anthropic-tools.js";
import { messagesBodyOf } from "./anthropic-wire.js";

/** What an Anthropic chat model is made of: the call's settings, the provider's connection and its protocol fields. */
export interface AnthropicChatParts {
  readonly settings: ResolvedModelSettings;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly connection: ProviderConnection;
  readonly anthropicVersion: string;
  readonly betas: readonly string[];
}

/** The call options of a bound model: besides the tool it must call (`tool_choice`), one call at a time. */
export interface AnthropicCallOptions extends BaseChatModelCallOptions {
  parallel_tool_calls?: boolean;
}

/**
 * The chat model of the native Anthropic driver: `POST /v1/messages` — JSON or server-sent events —
 * over the provider's connection, so every call runs under its timeout, retry policy, rate limit and
 * breaker, with no SDK. A `BaseChatModel`, so everything above it (PII, answer tools, traces, budgets,
 * the ledger, the snapshot guard) works as for any other provider.
 */
export class AnthropicChatModel extends BaseChatModel<AnthropicCallOptions> {
  constructor(
    private readonly parts: AnthropicChatParts,
    private readonly tools: readonly BindToolsInput[] = [],
    private readonly binding: ToolBinding = {},
  ) {
    super({});
  }

  _llmType(): string {
    return "anthropic";
  }

  /** The same model with the tools the caller bound and how it bound them. */
  override bindTools(
    tools: BindToolsInput[],
    binding: Partial<AnthropicCallOptions> = {},
  ): AnthropicChatModel {
    const { tool_choice: toolChoice, parallel_tool_calls: parallel } = binding;
    return new AnthropicChatModel(this.parts, tools, {
      tool_choice: toolChoice,
      parallel_tool_calls: parallel,
    });
  }

  override getLsParams(options: this["ParsedCallOptions"]): LangSmithParams {
    const { settings, connection, reasoning } = this.parts;
    return {
      ...super.getLsParams(options),
      ls_provider: connection.provider,
      ls_model_name: settings.model,
      ls_temperature: wireTemperatureOf("anthropic", settings, reasoning),
      ls_max_tokens: settings.maxTokens,
    };
  }

  /** The request: its body (an input the model cannot take is refused here, never sent) and its headers. */
  #requestOf(
    messages: readonly BaseMessage[],
    options: this["ParsedCallOptions"],
    stream: boolean,
  ): RequestInit & { body: string } {
    const { settings, connection, reasoning, promptCaching, anthropicVersion, betas } = this.parts;
    const binding = {
      tool_choice: options.tool_choice ?? this.binding.tool_choice,
      parallel_tool_calls: options.parallel_tool_calls ?? this.binding.parallel_tool_calls,
    };
    try {
      const body = messagesBodyOf({
        provider: connection.provider,
        model: settings.model,
        maxTokens: settings.maxTokens,
        temperature: temperatureOf(settings),
        reasoning,
        promptCaching,
        messages,
        tools: this.tools,
        binding,
        stream,
      });
      return {
        method: "POST",
        headers: {
          ...connection.headers,
          "content-type": "application/json",
          ...(connection.apiKey === undefined ? {} : { "x-api-key": connection.apiKey }),
          "anthropic-version": anthropicVersion,
          ...(betas.length === 0 ? {} : { "anthropic-beta": betas.join(",") }),
        },
        body: JSON.stringify(body),
        signal: options.signal,
      };
    } catch (error) {
      if (error instanceof ModelProviderInputError)
        throw unsupportedInputOf(error, { provider: connection.provider, model: settings.model });
      throw error;
    }
  }

  async #post(request: RequestInit): Promise<Response> {
    const { connection } = this.parts;
    const url = `${connection.baseUrl.replace(/\/$/, "")}/v1/messages`;
    const response = await connection.fetch(url, request);
    if (!response.ok) throw await errorOfResponse(response);
    return response;
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const request = this.#requestOf(messages, options, false);
    const response = await this.#post(request);
    const { provider } = this.parts.connection;
    return answeredChat({
      response,
      input: estimatedTokensOfJson(request.body),
      text: () => response.text(),
      spentOf: (body) => spentOfResponse(body, provider),
      read: async (body) => {
        const { message } = messageOfResponse(body, provider);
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
    const assembly = new MessageAssembly(this.parts.connection.provider);
    try {
      const response = await this.#post(this.#requestOf(messages, options, true));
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
            { chunk },
          );
        yield chunk;
      }
      if (!assembly.done) throw new EventStreamError("the stream ended before it was complete");
    } catch (error) {
      const { spent } = assembly;
      throw spent === undefined ? error : withPartialSpend(error, spent);
    }
  }
}
