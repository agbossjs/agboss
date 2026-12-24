import { wireTemperatureOf } from "../sampling.js";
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
import { withPartialSpend } from "../transport/stream-partial.js";
import { textWithin } from "../../cloud/bounded-body.js";
import { answeredChat } from "../transport/answered-chat.js";
import { MOST_ANSWER_BYTES } from "./bedrock-errors.js";
import { eventsOf } from "./bedrock-frames.js";
import { messageOfResponse, spentOfResponse } from "./bedrock-response.js";
import { MessageAssembly } from "./bedrock-stream.js";
import type { ToolBinding } from "./bedrock-tools.js";
import type { BedrockTransport } from "./bedrock-transport.js";
import { converseBodyOf } from "./bedrock-wire.js";

/** What a Bedrock chat model is made of: the call's settings, the provider's connection and its transport. */
export interface BedrockChatParts {
  readonly settings: ResolvedModelSettings;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly connection: ProviderConnection;
  readonly transport: BedrockTransport;
  readonly guardrail?:
    { readonly guardrailIdentifier: string; readonly guardrailVersion: string } | undefined;
}

/** The input tokens of a request, estimated: one per three characters of its text, no bytes of media. */
const estimatedInputOf = (body: string): number =>
  Math.ceil(body.replace(/"bytes":"[^"]*"/g, '"bytes":""').length / 3);

/**
 * The chat model of the native Bedrock driver: `Converse` and `ConverseStream` over the provider's
 * connection, SigV4-signed, so every call runs under its timeout, retry policy, rate limit and breaker,
 * with no SDK. A `BaseChatModel`, so everything above it (PII, answer tools, traces, budgets, the ledger,
 * the snapshot guard) works as for any other provider.
 */
export class BedrockChatModel extends BaseChatModel {
  constructor(
    private readonly parts: BedrockChatParts,
    private readonly tools: readonly BindToolsInput[] = [],
    private readonly binding: ToolBinding = {},
  ) {
    super({});
  }

  _llmType(): string {
    return "bedrock";
  }

  /** The same model with the tools the caller bound and how it bound them. */
  override bindTools(
    tools: BindToolsInput[],
    binding: Partial<BaseChatModelCallOptions> = {},
  ): BedrockChatModel {
    return new BedrockChatModel(this.parts, tools, { tool_choice: binding.tool_choice });
  }

  override getLsParams(options: this["ParsedCallOptions"]): LangSmithParams {
    const { settings, connection, reasoning } = this.parts;
    return {
      ...super.getLsParams(options),
      ls_provider: connection.provider,
      ls_model_name: settings.model,
      ls_temperature: wireTemperatureOf("bedrock", settings, reasoning),
      ls_max_tokens: settings.maxTokens,
    };
  }

  /** The request body (an input the model cannot take is refused here, never sent). */
  #bodyOf(messages: readonly BaseMessage[], options: this["ParsedCallOptions"]): string {
    const { settings, connection, reasoning, promptCaching, guardrail } = this.parts;
    try {
      return JSON.stringify(
        converseBodyOf({
          provider: connection.provider,
          model: settings.model,
          maxTokens: settings.maxTokens,
          temperature: settings.temperature,
          reasoning,
          promptCaching,
          messages,
          tools: this.tools,
          binding: { tool_choice: options.tool_choice ?? this.binding.tool_choice },
          guardrail,
        }),
      );
    } catch (error) {
      if (error instanceof ModelProviderInputError)
        throw unsupportedInputOf(error, { provider: connection.provider, model: settings.model });
      throw error;
    }
  }

  async #post(body: string, operation: "converse" | "converse-stream", signal?: AbortSignal) {
    return await this.parts.transport.post({
      model: this.parts.settings.model,
      operation,
      body,
      signal,
    });
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const request = this.#bodyOf(messages, options);
    const response = await this.#post(request, "converse", options.signal);
    const { provider } = this.parts.connection;
    return answeredChat({
      response,
      input: estimatedInputOf(request),
      text: () => textWithin(response, MOST_ANSWER_BYTES, "Bedrock's Converse"),
      spentOf: (body) => spentOfResponse(body, provider),
      read: async (body) => {
        const { message } = messageOfResponse(body, provider, this.parts.settings.model);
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
    const { connection, settings } = this.parts;
    const body = this.#bodyOf(messages, options);
    const assembly = new MessageAssembly(
      connection.provider,
      settings.model,
      estimatedInputOf(body),
    );
    try {
      const response = await this.#post(body, "converse-stream", options.signal);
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
      if (!assembly.done) throw new EventStreamError("the stream ended before it was complete");
    } catch (error) {
      const { spent } = assembly;
      throw spent === undefined ? error : withPartialSpend(error, spent);
    }
  }
}
