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
import type { ModelOperation, ModelOutcome } from "../../metrics/model-metric-specs.js";
import { outcomeOfFailure } from "./call-outcome.js";
import { currentOperation } from "./operation-scope.js";

/**
 * A model call timed and counted (#1612), whatever carries it: a chat model's `_generate` or
 * `_streamResponseChunks`, a decision, an embeddings batch. The provider and model are those that serve
 * it — a fallback hop is its own chat model, so its own call —; the duration is the call's whole
 * latency on the instance's monotonic clock; the call's result and its error are the caller's, untouched.
 */

/** Who serves the call, and what it is for (read off the step when not said). */
export interface CallAbout {
  readonly provider: string;
  readonly model: string;
  readonly operation?: ModelOperation;
}

/** The moment a call's first content arrived, told by the code that reads the stream. */
export interface CallProbe {
  firstContent(): void;
}

/** One call being counted: `done` tells how it ended, once. */
export interface CountedCall extends CallProbe {
  succeeded(): void;
  failed(error: unknown): void;
}

/** Starts counting a call: the clock is read now, the outcome when `succeeded` or `failed` is told. */
export function countedCall(
  meters: CallMeters,
  about: CallAbout,
  signal?: AbortSignal,
): CountedCall {
  const { clock } = meters;
  const operation = about.operation ?? currentOperation();
  const startedAt = clock.monotonicNow();
  let firstAt: number | undefined;
  let isTold = false;
  const told = (outcome: ModelOutcome): void => {
    if (isTold) return;
    isTold = true;
    const endedAt = clock.monotonicNow();
    meters.models.call({
      provider: about.provider,
      model: about.model,
      operation,
      outcome,
      seconds: Math.max(0, endedAt - startedAt) / 1000,
      ttftSeconds: firstAt === undefined ? undefined : Math.max(0, firstAt - startedAt) / 1000,
    });
  };
  return {
    firstContent: () => {
      firstAt ??= clock.monotonicNow();
    },
    succeeded: () => {
      told("succeeded");
    },
    failed: (error) => {
      told(outcomeOfFailure(error, signal));
    },
  };
}

/** `run` as one counted call; `signal` is the caller's own, whose abort makes a failure a cancel. */
export async function measuredCall<TResult>(
  meters: CallMeters,
  about: CallAbout,
  run: () => Promise<TResult>,
  signal?: AbortSignal,
): Promise<TResult> {
  const call = countedCall(meters, about, signal);
  try {
    const result = await run();
    call.succeeded();
    return result;
  } catch (error) {
    call.failed(error);
    throw error;
  }
}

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
 * `chat` with its calls counted (#1612): its `_generate` and `_streamResponseChunks` — the one place
 * every call of it, tools bound or not, passes through — run under `measuredCall`. A streamed call
 * also tells the moment of its first content (TTFT); a call that is not streamed never does. The
 * methods are wrapped on the instance, so the model is the same class it was; a model that cannot
 * stream is left unable to.
 */
export function meteredChat<TChat extends BaseChatModel>(
  chat: TChat,
  about: CallAbout,
  meters: () => CallMeters | undefined,
): TChat {
  const generate = methodOf(chat, "_generate") as Generate | undefined;
  if (generate === undefined) return chat;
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
  const stream = methodOf(chat, "_streamResponseChunks") as Stream | undefined;
  const isInherited =
    Reflect.get(chat, "_streamResponseChunks") ===
    Reflect.get(BaseChatModel.prototype, "_streamResponseChunks");
  if (stream === undefined || isInherited) return chat;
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
      call.failed(new DOMException("the stream was closed", "AbortError"));
    }
  };
  Reflect.set(chat, "_streamResponseChunks", streaming);
  return chat;
}
