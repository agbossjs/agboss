import { AsyncLocalStorage } from "node:async_hooks";
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
  type ChatGenerationChunk,
  type ChatResult,
} from "../../langchain-adapter/models.js";
import type { BaseMessage } from "../../langchain-adapter/messages.js";
import type { CallbackManagerForLLMRun } from "../../langchain-adapter/runnables.js";
import type { CallMeters } from "../../metrics/call-meters.js";
import { RETRIED } from "../../finops/fallback-mark.js";
import { hearingRetries, hearingStreamRetries } from "../transport/billed-answer.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import { LazyChatModel } from "../lazy-chat-model.js";
import { type CallAbout, countedCall, measuredCall } from "./metered-call.js";

type Options = BaseChatModelCallOptions;
type Generate = (
  messages: BaseMessage[],
  options: Options,
  runManager?: CallbackManagerForLLMRun,
) => Promise<ChatResult>;
type Stream = (
  messages: BaseMessage[],
  options: Options,
  runManager?: CallbackManagerForLLMRun,
) => AsyncGenerator<ChatGenerationChunk>;

/**
 * Set while a counted `_generate` runs: a model whose `_generate` streams inside (an OpenAI-compatible client does)
 * calls its own, wrapped, `_streamResponseChunks` — one call, counted once, by the outer method.
 */
const counting = new AsyncLocalStorage<true>();

const markRetried = (message: BaseMessage, retried: readonly PartialSpend[]): void => {
  message.response_metadata = { ...message.response_metadata, [RETRIED]: retried };
};

/** A call of one provider's model, its answer marked with what its retried attempts were billed (review 0.1.4 M1). */
async function withRetried(call: () => Promise<ChatResult>): Promise<ChatResult> {
  const { answer, retried } = await hearingRetries(call);
  const message = answer.generations[0]?.message;
  if (retried.length > 0 && message !== undefined) markRetried(message, retried);
  return answer;
}

/** `stream`, its first chunk marked with what the attempts before it were billed. */
const heardStream =
  (stream: Stream): Stream =>
  (...call) =>
    hearingStreamRetries(stream(...call), ({ message }, retried) => {
      markRetried(message, retried);
    });

/** Whether a streamed chunk carries content: a token of text, or the start of a tool call. */
function hasContent(chunk: ChatGenerationChunk): boolean {
  if (chunk.text !== "") return true;
  const calls: unknown = Reflect.get(chunk.message, "tool_call_chunks");
  return Array.isArray(calls) && calls.length > 0;
}

/** The method `name` of `target`, bound to the chat it was read from; `undefined` when it is none. */
function methodOf(target: object, name: string): ((...args: never[]) => unknown) | undefined {
  const found: unknown = Reflect.get(target, name);
  return typeof found === "function"
    ? (found.bind(target) as (...args: never[]) => unknown)
    : undefined;
}

/**
 * `bindTools` made to give a counted model too (#1612): a driver's chat model builds a new instance there, one with
 * the plain methods, and the agent loop's every call is made on that one.
 */
function meterBinding(
  chat: BaseChatModel,
  about: CallAbout,
  meters: () => CallMeters | undefined,
): void {
  const bind = methodOf(chat, "bindTools") as ((...args: unknown[]) => unknown) | undefined;
  if (bind === undefined) return;
  Reflect.set(chat, "bindTools", (...args: unknown[]): unknown => {
    const bound = bind(...args);
    return bound instanceof BaseChatModel ? meteredChat(bound, about, meters) : bound;
  });
}

/**
 * `chat` with its calls counted (#1612): its `_generate` and `_streamResponseChunks` — the one place
 * every call of it, tools bound or not, passes through — run under `measuredCall`. A streamed call
 * also tells the moment of its first content (TTFT); a call that is not streamed never does. The
 * methods are wrapped on the instance (and on every instance its `bindTools` makes), so the model is the same class it was; a model that cannot
 * stream is left unable to.
 */
export function meteredChat<TChat extends BaseChatModel>(
  chat: TChat,
  about: CallAbout,
  meters: () => CallMeters | undefined,
): TChat {
  // a lazy model is the real model's own on each call: the real one, bound or not, is the one counted
  if (chat instanceof LazyChatModel)
    return chat.through((real) => meteredChat(real, about, meters));
  meterBinding(chat, about, meters);
  const made = methodOf(chat, "_generate") as Generate | undefined;
  if (made === undefined) return chat;
  const generate: Generate = (...call) => withRetried(() => made(...call));
  const generating: Generate = (messages, options, runManager) => {
    const live = meters();
    if (live === undefined || counting.getStore() === true)
      return generate(messages, options, runManager);
    return counting.run(true, () =>
      measuredCall(live, about, () => generate(messages, options, runManager), options.signal),
    );
  };
  Reflect.set(chat, "_generate", generating);
  // a model that cannot stream keeps the base class's `_streamResponseChunks`: it is not replaced by one that seems to
  const madeStream = methodOf(chat, "_streamResponseChunks") as Stream | undefined;
  const isInherited =
    Reflect.get(chat, "_streamResponseChunks") ===
    Reflect.get(BaseChatModel.prototype, "_streamResponseChunks");
  if (madeStream === undefined || isInherited) return chat;
  const stream = heardStream(madeStream);
  const streaming: Stream = async function* (messages, options, runManager) {
    const live = meters();
    if (live === undefined || counting.getStore() === true) {
      yield* stream(messages, options, runManager);
      return;
    }
    const call = countedCall(live, about, options.signal);
    try {
      for await (const chunk of stream(messages, options, runManager)) {
        if (hasContent(chunk)) call.firstContent();
        yield chunk;
      }
      call.succeeded();
    } catch (error) {
      call.failed(error);
      throw error;
    } finally {
      // a consumer that stopped reading ended the call: counted once, as cancelled
      call.failed(new DOMException(undefined, "AbortError"));
    }
  };
  Reflect.set(chat, "_streamResponseChunks", streaming);
  return chat;
}
