import type { AIMessage } from "../langchain-adapter/messages.js";

/** Why a chat model stopped: the OpenAI contract's `finish_reason` (OpenRouter reports it too). */
export enum FinishReason {
  /** The model finished its answer. */
  Stop = "stop",
  /** Cut at the call's `max_tokens`. */
  Length = "length",
  /** The model stopped to call tools. */
  ToolCalls = "tool_calls",
  /** The provider's content filter stopped the answer. */
  ContentFilter = "content_filter",
}

const KNOWN: ReadonlyMap<string, FinishReason> = new Map(
  Object.values(FinishReason).map((reason) => [reason, reason]),
);

/** A provider's own words for a reason the contract names. */
const ALIASES: ReadonlyMap<string, FinishReason> = new Map([
  ["function_call", FinishReason.ToolCalls],
  ["end_turn", FinishReason.Stop],
  ["max_tokens", FinishReason.Length],
  // a finished answer (#1875): Together AI's word, then those of Text Generation Inference
  ["eos", FinishReason.Stop],
  ["eos_token", FinishReason.Stop],
  ["stop_sequence", FinishReason.Stop],
]);

const reasonNamed = (reported: string): FinishReason | undefined =>
  KNOWN.get(reported) ?? ALIASES.get(reported);

/** The reason a message says it stopped for, when it says one the contract knows. */
export function finishReasonOf(message: AIMessage): FinishReason | undefined {
  const reported = (message.response_metadata as { readonly finish_reason?: unknown })
    .finish_reason;
  if (typeof reported !== "string") return undefined;
  return reasonNamed(reported);
}

/** What a message says it stopped for: `finish_reason`, or the `stop_reason` a driver with no word for it writes. */
function reportedStopOf(message: AIMessage): unknown {
  const { finish_reason, stop_reason } = message.response_metadata as {
    readonly finish_reason?: unknown;
    readonly stop_reason?: unknown;
  };
  return finish_reason ?? stop_reason ?? undefined;
}

/**
 * How a call ended when it is not known to have finished its answer: the contract's reason, or "unknown" for
 * one the contract does not name — a `finish_reason`, or the `stop_reason` a driver that has no word for it
 * writes alone; `undefined` for a finished answer and for a message that gives no reason at all.
 */
export function unfinishedReasonOf(message: AIMessage): FinishReason | "unknown" | undefined {
  const reported = reportedStopOf(message);
  if (reported === undefined) return undefined;
  const reason = typeof reported === "string" ? reasonNamed(reported) : undefined;
  return reason === FinishReason.Stop ? undefined : (reason ?? "unknown");
}

/** Whether the message says why it stopped, in any word: one that does not may be cut without anyone knowing. */
export const saysWhyItStopped = (message: AIMessage): boolean =>
  reportedStopOf(message) !== undefined;

/** A provider's word for why it stopped, when it is a plain word: safe in a message or a log line. */
export function stopWordOf(message: AIMessage): string | undefined {
  const reported = reportedStopOf(message);
  return typeof reported === "string" && /^[\w.-]{1,64}$/u.test(reported) ? reported : undefined;
}

/** Whether the answer was cut at the call's `max_tokens` (`finish_reason: "length"`). */
export const isCutAtLimit = (message: AIMessage): boolean =>
  finishReasonOf(message) === FinishReason.Length;
