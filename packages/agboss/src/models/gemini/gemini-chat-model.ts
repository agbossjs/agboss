import type { CallbackManagerForLLMRun } from "../../langchain-adapter/runnables.js";
import {
  BaseChatModel,
  type BindToolsInput,
  type LangSmithParams,
  ChatGenerationChunk,
  type ChatResult,
} from "../../langchain-adapter/models.js";
import { AIMessage, AIMessageChunk, type BaseMessage } from "../../langchain-adapter/messages.js";
import type { ChatRequest } from "../handler.js";
import { temperatureOf } from "../sampling.js";
import { toolDefinitionsOf } from "../transport/messages.js";
import { ModelProviderInputError, unsupportedInputOf } from "../transport/input-error.js";
import { answeredChat, estimatedTokensOfJson } from "../transport/answered-chat.js";
import { withPartialSpend } from "../transport/stream-partial.js";
import type { ModelProviderToolDefinition } from "../transport/transport.js";
import { GeminiAnswer, type GeminiEnd } from "./gemini-answer.js";
import { requestBodyOf } from "./gemini-request.js";
import { GeminiResponseError, responseOf } from "./gemini-response.js";
import { eventsOf } from "./gemini-stream.js";
import type { GeminiMethod, GeminiTransport } from "./gemini-transport.js";
import { usageMetadataOf } from "./gemini-pricing.js";

/** What a Gemini chat model is made of: the call's settings and the connection's transport. */
export interface GeminiChatParts {
  readonly request: ChatRequest;
  readonly transport: GeminiTransport;
}

/** The fields of an answer's last message: why it stopped, what it used, the model version that served it. */
function endFieldsOf(end: GeminiEnd): Pick<AIMessageChunk, "usage_metadata" | "response_metadata"> {
  return {
    ...(end.usage === undefined ? {} : { usage_metadata: usageMetadataOf(end.usage) }),
    response_metadata: {
      finish_reason: end.finish.reason,
      // read by the snapshot guard (#1461): the model the API says it served
      ...(end.modelVersion === undefined ? {} : { modelVersion: end.modelVersion }),
    },
  };
}

/**
 * A chat model over the Gemini API (#1518), on no SDK: `generateContent` for a call, and
 * `streamGenerateContent?alt=sse` for one whose text is streamed. Every request goes through the
 * provider's own `fetch` (its timeout, retry policy, rate limit and breaker), and every answer is
 * accounted as the API reports it.
 */
export class GeminiChatModel extends BaseChatModel {
  constructor(
    private readonly parts: GeminiChatParts,
    private readonly tools: readonly ModelProviderToolDefinition[] = [],
    private readonly binding: Readonly<Record<string, unknown>> = {},
  ) {
    super({});
  }

  _llmType(): string {
    return "gemini";
  }

  /** The same model with the tools the caller bound, and the call options they came with. */
  override bindTools(
    tools: BindToolsInput[],
    binding: Record<string, unknown> = {},
  ): GeminiChatModel {
    return new GeminiChatModel(this.parts, toolDefinitionsOf(tools), binding);
  }

  override getLsParams(options: this["ParsedCallOptions"]): LangSmithParams {
    const { settings, connection } = this.parts.request;
    return {
      ...super.getLsParams(options),
      ls_provider: connection.provider,
      ls_model_name: settings.model,
      ls_temperature: temperatureOf(settings),
      ls_max_tokens: settings.maxTokens,
    };
  }

  /** The request's body; a file Gemini does not read is `model.unsupported-input`, the call's own refusal. */
  private bodyOf(messages: readonly BaseMessage[], options: Readonly<Record<string, unknown>>) {
    const { settings, reasoning, connection } = this.parts.request;
    try {
      return requestBodyOf({
        messages,
        tools: this.tools,
        settings,
        reasoning,
        options: { ...this.binding, ...options },
      });
    } catch (error) {
      if (error instanceof ModelProviderInputError)
        throw unsupportedInputOf(error, { provider: connection.provider, model: settings.model });
      throw error;
    }
  }

  private send(
    method: GeminiMethod,
    body: ReturnType<typeof requestBodyOf>,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const { transport, request } = this.parts;
    return transport.post(request.settings.model, method, body, signal);
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const answer = new GeminiAnswer(this.parts.request.settings.model);
    const body = this.bodyOf(messages, options);
    const response = await this.send("generateContent", body, options.signal);
    return answeredChat({
      response,
      input: estimatedTokensOfJson(JSON.stringify(body)),
      text: () => response.text(),
      spentOf: () => (answer.spent === undefined ? undefined : { usage: answer.spent }),
      read: async (given) => {
        // a body that is no JSON is no object either: the answer that names no field
        const delta = answer.add(responseOf(given));
        const end = answer.end();
        const message = new AIMessage({
          content: delta.text,
          tool_calls: [...delta.calls],
          ...endFieldsOf(end),
        });
        if (delta.text !== "") await runManager?.handleLLMNewToken(delta.text);
        return { generations: [{ text: delta.text, message }] };
      },
    });
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const answer = new GeminiAnswer(this.parts.request.settings.model);
    try {
      const { body } = await this.send(
        "streamGenerateContent",
        this.bodyOf(messages, options),
        options.signal,
      );
      if (body === null) throw new GeminiResponseError("body");
      for await (const event of eventsOf(body)) {
        const { text, calls } = answer.add(event);
        if (text === "" && calls.length === 0) continue;
        const message = new AIMessageChunk({ content: text, tool_calls: [...calls] });
        const chunk = new ChatGenerationChunk({ message, text });
        if (text !== "")
          await runManager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, {
            chunk,
          });
        yield chunk;
      }
      const message = new AIMessageChunk({ content: "", ...endFieldsOf(answer.end()) });
      yield new ChatGenerationChunk({ message, text: message.text });
    } catch (error) {
      throw spendOf(error, answer);
    }
  }
}

/** `error` carrying what the call used so far: the provider bills a call that failed after it was answered. */
function spendOf(error: unknown, answer: GeminiAnswer): unknown {
  const { spent } = answer;
  return spent === undefined ? error : withPartialSpend(error, { usage: spent });
}
