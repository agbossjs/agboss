import { AIMessage, type MessageContent } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { FinishReason } from "../finish-reason.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import { callUsageOf, usageMetadataOf, type CallUsage } from "./anthropic-usage.js";
import { isRecord } from "./anthropic-types.js";

/** The finish reason of the framework for the API's `stop_reason`; none for one it does not know. */
const FINISH_REASONS: ReadonlyMap<unknown, FinishReason> = new Map([
  ["end_turn", FinishReason.Stop],
  ["stop_sequence", FinishReason.Stop],
  ["max_tokens", FinishReason.Length],
  ["model_context_window_exceeded", FinishReason.Length],
  ["tool_use", FinishReason.ToolCalls],
  ["refusal", FinishReason.ContentFilter],
]);

/** What a finished message says about itself, as `response_metadata` (the served model first: #1461's guard reads it). */
/** What the answer's `response_metadata` holds. */
export interface AnswerMetadata {
  readonly model_name: string;
  readonly model: string;
  readonly cache_write_1h_input_tokens: number;
  readonly id?: string;
  readonly stop_reason?: string;
  readonly finish_reason?: FinishReason;
  readonly [field: string]: unknown;
}

export function metadataOf(served: {
  readonly id?: unknown;
  readonly model: string;
  readonly stop: unknown;
  readonly hourWrites: number;
}): AnswerMetadata {
  const reason = FINISH_REASONS.get(served.stop);
  return {
    model_name: served.model,
    model: served.model,
    // the chunks of a stream merge their token details by name, and this one is not LangChain's: the metadata keeps it
    cache_write_1h_input_tokens: served.hourWrites,
    ...(typeof served.id === "string" ? { id: served.id } : {}),
    ...(typeof served.stop === "string" ? { stop_reason: served.stop } : {}),
    ...(reason === undefined ? {} : { finish_reason: reason }),
  };
}

const malformed = (provider: string, why: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${provider}: the response is no message: ${why}` });

interface Parsed {
  text: string;
  thinking: { type: string; [field: string]: unknown }[];
  calls: { id: string; name: string; args: Record<string, unknown>; type: "tool_call" }[];
}

/** A `tool_use` block as a tool call; one without an id, a name or an input object is no message. */
function callOf(
  block: Readonly<Record<string, unknown>>,
  provider: string,
): Parsed["calls"][number] {
  const { id, name, input } = block;
  if (typeof id !== "string" || typeof name !== "string" || !isRecord(input))
    throw malformed(provider, "a tool call has no id, name or input");
  return { id, name, args: { ...input }, type: "tool_call" };
}

function blocksOf(content: unknown, provider: string): Parsed {
  if (!Array.isArray(content)) throw malformed(provider, "no content");
  const parsed: Parsed = { text: "", thinking: [], calls: [] };
  for (const block of content as unknown[]) {
    if (!isRecord(block)) throw malformed(provider, "a content block is not an object");
    if (block.type === "text" && typeof block.text === "string") parsed.text += block.text;
    else if (block.type === "thinking" || block.type === "redacted_thinking")
      parsed.thinking.push({ ...block, type: block.type });
    else if (block.type === "tool_use") parsed.calls.push(callOf(block, provider));
  }
  return parsed;
}

/** What an answer that is no message was billed, as it reported it. @throws ConfigError.ModelProvider when it reported none. */
export function spentOfResponse(body: unknown, provider: string): PartialSpend {
  const { cacheWrite1hTokens, ...usage } = callUsageOf(
    isRecord(body) ? body.usage : undefined,
    provider,
  );
  return { usage, cacheWrite1hTokens };
}

/** Usage of a message, and the message itself: the call's answer as the agent loop reads it. */
export function messageOfResponse(
  body: unknown,
  provider: string,
): { message: AIMessage; usage: CallUsage } {
  if (!isRecord(body) || body.type !== "message")
    throw malformed(provider, "its type is not message");
  if (typeof body.model !== "string" || body.model === "")
    throw malformed(provider, "it names no model");
  const { text, thinking, calls } = blocksOf(body.content, provider);
  const usage = callUsageOf(body.usage, provider);
  // a message with thinking is blocks (thinking first); without, its text, like every other provider's
  const content: MessageContent =
    thinking.length === 0 ? text : [...thinking, ...(text === "" ? [] : [{ type: "text", text }])];
  const message = new AIMessage({
    content,
    tool_calls: calls,
    usage_metadata: usageMetadataOf(usage),
    response_metadata: metadataOf({
      id: body.id,
      model: body.model,
      stop: body.stop_reason,
      hourWrites: usage.cacheWrite1hTokens,
    }),
  });
  return { message, usage };
}
