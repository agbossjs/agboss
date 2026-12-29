import { AIMessage, type MessageContent } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { FinishReason } from "../finish-reason.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import { callUsageOf, usageMetadataOf, type CallUsage } from "./bedrock-usage.js";
import { isRecord } from "./bedrock-types.js";

/** The finish reason of the framework for Converse's `stopReason`; none for one it does not know. */
const FINISH_REASONS: ReadonlyMap<unknown, FinishReason> = new Map([
  ["end_turn", FinishReason.Stop],
  ["stop_sequence", FinishReason.Stop],
  ["max_tokens", FinishReason.Length],
  ["model_context_window_exceeded", FinishReason.Length],
  ["tool_use", FinishReason.ToolCalls],
  ["guardrail_intervened", FinishReason.ContentFilter],
  ["content_filtered", FinishReason.ContentFilter],
]);

/** What the answer's `response_metadata` holds: the model asked for first (#1461's guard reads it; Converse names no other). */
export interface AnswerMetadata {
  readonly model_name: string;
  readonly model: string;
  readonly cache_write_1h_input_tokens: number;
  readonly stop_reason?: string;
  readonly finish_reason?: FinishReason;
  readonly [field: string]: unknown;
}

export function metadataOf(served: {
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

/** A `toolUse` block as a tool call; one without an id, a name or an input object is no message. */
function callOf(
  block: Readonly<Record<string, unknown>>,
  provider: string,
): Parsed["calls"][number] {
  const { toolUseId, name, input } = block;
  if (typeof toolUseId !== "string" || typeof name !== "string" || !isRecord(input))
    throw malformed(provider, "a tool call has no id, name or input");
  return { id: toolUseId, name, args: { ...input }, type: "tool_call" };
}

/** A `reasoningContent` block as the framework's thinking block (the shape Anthropic's driver gives too). */
function thinkingOf(block: Readonly<Record<string, unknown>>): Parsed["thinking"] {
  const text = block.reasoningText;
  if (isRecord(text) && typeof text.text === "string")
    return [
      {
        type: "thinking",
        thinking: text.text,
        ...(typeof text.signature === "string" ? { signature: text.signature } : {}),
      },
    ];
  return typeof block.redactedContent === "string"
    ? [{ type: "redacted_thinking", data: block.redactedContent }]
    : [];
}

function blocksOf(content: unknown, provider: string): Parsed {
  if (!Array.isArray(content)) throw malformed(provider, "no content");
  const parsed: Parsed = { text: "", thinking: [], calls: [] };
  for (const block of content as unknown[]) {
    if (!isRecord(block)) throw malformed(provider, "a content block is not an object");
    if (typeof block.text === "string") parsed.text += block.text;
    else if (isRecord(block.reasoningContent))
      parsed.thinking.push(...thinkingOf(block.reasoningContent));
    else if (isRecord(block.toolUse)) parsed.calls.push(callOf(block.toolUse, provider));
  }
  return parsed;
}

/** What an answer that is no message was billed, as it reported it. @throws ConfigError.ModelProvider when it reported none. */
export const spentOfResponse = (body: unknown, provider: string): PartialSpend => {
  const { cacheWrite1hTokens, ...usage } = callUsageOf(
    isRecord(body) ? body.usage : undefined,
    provider,
  );
  return { usage, cacheWrite1hTokens };
};

/** Usage of a message, and the message itself: the call's answer as the agent loop reads it. */
export function messageOfResponse(
  body: unknown,
  provider: string,
  model: string,
): { message: AIMessage; usage: CallUsage } {
  const output = isRecord(body) && isRecord(body.output) ? body.output : undefined;
  const reply = output !== undefined && isRecord(output.message) ? output.message : undefined;
  if (reply === undefined || !isRecord(body))
    throw malformed(provider, "it holds no output message");
  const { text, thinking, calls } = blocksOf(reply.content, provider);
  const usage = callUsageOf(body.usage, provider);
  // a message with thinking is blocks (thinking first); without, its text, like every other provider's
  const content: MessageContent =
    thinking.length === 0 ? text : [...thinking, ...(text === "" ? [] : [{ type: "text", text }])];
  const message = new AIMessage({
    content,
    tool_calls: calls,
    usage_metadata: usageMetadataOf(usage),
    response_metadata: metadataOf({
      model,
      stop: body.stopReason,
      hourWrites: usage.cacheWrite1hTokens,
    }),
  });
  return { message, usage };
}
