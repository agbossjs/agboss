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
const ALIASES: Readonly<Record<string, FinishReason>> = {
  function_call: FinishReason.ToolCalls,
  end_turn: FinishReason.Stop,
  max_tokens: FinishReason.Length,
};

/** The reason a message says it stopped for, when it says one the contract knows. */
export function finishReasonOf(message: AIMessage): FinishReason | undefined {
  const reported = (message.response_metadata as { readonly finish_reason?: unknown })
    .finish_reason;
  if (typeof reported !== "string") return undefined;
  return KNOWN.get(reported) ?? ALIASES[reported];
}

/**
 * How a call ended when it is not known to have finished its answer: the contract's reason, or "unknown" for
 * one the contract does not name; `undefined` for a finished answer and for a message that gives no reason.
 */
export function unfinishedReasonOf(message: AIMessage): FinishReason | "unknown" | undefined {
  const { finish_reason: reported } = message.response_metadata as {
    readonly finish_reason?: unknown;
  };
  if (reported === undefined || reported === null) return undefined;
  const reason = finishReasonOf(message) ?? "unknown";
  return reason === FinishReason.Stop ? undefined : reason;
}

/** Whether the answer was cut at the call's `max_tokens` (`finish_reason: "length"`). */
export const isCutAtLimit = (message: AIMessage): boolean =>
  finishReasonOf(message) === FinishReason.Length;
