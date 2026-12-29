import type { CallbackManagerForLLMRun, Runnable } from "../langchain-adapter/runnables.js";
import type { BaseLanguageModelInput } from "../langchain-adapter/models.js";
import { AIMessage, AIMessageChunk, type BaseMessage } from "../langchain-adapter/messages.js";
import { errorChainOf } from "../core/error-causes.js";
import { ModelCallError } from "./circuit-breaker.js";
import { causesOf, hasCallerLeft, isFailoverError } from "./failover-error.js";
import { markedFallbackMessage, presentFields } from "./fallback.js";
import type { EarlierShare, FallbackServer } from "./transport/stream-partial.js";
import { EventStreamError } from "./calls/event-stream-guard.js";

/** A streamed call of a fallback model's chat model (#1005). */

/** Whether text of a call has gone out: a failed call that told text is a void one. */
export interface Told {
  text: boolean;
  /** The characters of text that came (#1399: what a failed provider is counted from). */
  chars: number;
}

/**
 * One streamed call (untraced: the fallback model's run is the call's): its tokens go to the run
 * as they come — the run's stream hears them — and the whole answer is returned.
 */
export async function streamedAnswer(
  model: Runnable<BaseLanguageModelInput, AIMessageChunk>,
  messages: BaseMessage[],
  runManager: CallbackManagerForLLMRun | undefined,
  signal: AbortSignal | undefined,
  told: Told,
): Promise<AIMessageChunk> {
  const stream = await model.stream(messages, {
    callbacks: [],
    ...presentFields({ signal }),
  });
  let answer: AIMessageChunk | undefined;
  for await (const chunk of stream) {
    if (chunk.text !== "") {
      told.text = true;
      told.chars += chunk.text.length;
      await runManager?.handleLLMNewToken(chunk.text);
    }
    answer = answer === undefined ? chunk : answer.concat(chunk);
  }
  if (answer === undefined) throw new EventStreamError("the model answered nothing");
  return answer;
}

/** A fallback's streamed answer marked with the fallback's model and prices (the mark is made on a message). */
export function markedChunk(
  answer: AIMessageChunk,
  server: FallbackServer,
  earlier: readonly EarlierShare[] = [],
): AIMessageChunk {
  const whole = new AIMessage({
    content: answer.content,
    // Stryker disable next-line ArrayDeclaration: a chunk always has its calls, the default is the type's
    tool_calls: answer.tool_calls ?? [],
    response_metadata: answer.response_metadata,
    ...presentFields({
      additional_kwargs: answer.additional_kwargs,
      usage_metadata: answer.usage_metadata,
      id: answer.id,
    }),
  });
  const marked = markedFallbackMessage(whole, server, earlier);
  return new AIMessageChunk({
    content: marked.content,
    // Stryker disable next-line ArrayDeclaration: a message always has its calls, the default is the type's
    tool_calls: whole.tool_calls ?? [],
    response_metadata: marked.response_metadata,
    ...presentFields({
      additional_kwargs: whole.additional_kwargs,
      usage_metadata: whole.usage_metadata,
      id: whole.id,
    }),
  });
}

/** Whether a call failed because the breaker opened (the error, or one of its causes). */
export function isCircuitOpen(error: unknown): boolean {
  for (const cause of errorChainOf(error, { limit: Number.POSITIVE_INFINITY })) {
    if (cause instanceof ModelCallError && cause.code === "model.circuit-open") return true;
  }
  return false;
}

/** Whether a hop's streamed call failed for the provider's own reasons: as a plain call's, or its stream was cut. */
export function isStreamFailover(error: unknown, signal: AbortSignal | undefined): boolean {
  if (isFailoverError(error, signal)) return true;
  if (hasCallerLeft(signal)) return false;
  return [...causesOf(error)].some((cause) => cause instanceof EventStreamError);
}
