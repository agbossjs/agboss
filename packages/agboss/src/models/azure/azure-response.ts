import { AIMessage } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { isRecord } from "../calls/event-stream.js";
import { FinishReason } from "../finish-reason.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import { callUsageOf, usageMetadataOf, type CallUsage } from "./azure-usage.js";

/** The API's own words for a finish reason of the framework; every other the contract names is its own text (`stop`, `length`, `tool_calls`, `content_filter`). */
const FINISH_ALIASES: ReadonlyMap<string, FinishReason> = new Map([
  ["function_call", FinishReason.ToolCalls],
]);

/** What the answer's `response_metadata` holds: the model Azure served first (the snapshot guard reads it). */
export function metadataOf(served: {
  readonly id?: unknown;
  readonly model: string;
  readonly finish: unknown;
}): Record<string, unknown> {
  return {
    model_name: served.model,
    model: served.model,
    ...(typeof served.id === "string" ? { id: served.id } : {}),
    ...(typeof served.finish === "string"
      ? { finish_reason: FINISH_ALIASES.get(served.finish) ?? served.finish }
      : {}),
  };
}

const malformed = (provider: string, why: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${provider}: the response is no completion: ${why}` });

/** A tool call's arguments: the JSON text of an object, an empty one for none. */
function argumentsOf(raw: unknown, provider: string): unknown {
  try {
    return JSON.parse(typeof raw === "string" && raw !== "" ? raw : "{}");
  } catch {
    throw malformed(provider, "a tool call's arguments are no JSON");
  }
}

/** A `tool_calls` entry as a tool call; one with no id, name or JSON object of arguments is no completion. */
function callOf(raw: unknown, provider: string) {
  if (!isRecord(raw) || !isRecord(raw.function))
    throw malformed(provider, "a tool call has no function");
  const { id } = raw;
  const fn = raw.function;
  const args = argumentsOf(fn.arguments, provider);
  if (typeof id !== "string" || typeof fn.name !== "string" || !isRecord(args))
    throw malformed(provider, "a tool call has no id, name or arguments object");
  return { id, name: fn.name, args: { ...args }, type: "tool_call" as const };
}

/** What an answer that is no message was billed, as it reported it. @throws ConfigError.ModelProvider when it reported none. */
export function spentOfResponse(body: unknown, provider: string): PartialSpend {
  const usage = callUsageOf(isRecord(body) ? body.usage : undefined, provider);
  const { inputTokens, outputTokens, cacheReadTokens } = usage;
  return { usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 } };
}

/** The message of a completion and its usage: the call's answer as the agent loop reads it. */
export function messageOfResponse(
  body: unknown,
  provider: string,
): { message: AIMessage; usage: CallUsage } {
  const choice =
    isRecord(body) && Array.isArray(body.choices) ? (body.choices as unknown[])[0] : undefined;
  if (!isRecord(body) || !isRecord(choice) || !isRecord(choice.message))
    throw malformed(provider, "it holds no choice with a message");
  if (typeof body.model !== "string" || body.model === "")
    throw malformed(provider, "it names no model");
  const { message: reply } = choice;
  const calls = Array.isArray(reply.tool_calls) ? (reply.tool_calls as unknown[]) : [];
  const usage = callUsageOf(body.usage, provider);
  const message = new AIMessage({
    content: typeof reply.content === "string" ? reply.content : "",
    tool_calls: calls.map((call) => callOf(call, provider)),
    usage_metadata: usageMetadataOf(usage),
    response_metadata: metadataOf({ id: body.id, model: body.model, finish: choice.finish_reason }),
  });
  return { message, usage };
}
