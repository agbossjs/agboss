import type { BaseMessage } from "../../langchain-adapter/messages.js";
import { type BindToolsInput, convertToOpenAITool } from "../../langchain-adapter/models.js";
import { CacheRetention, type PromptCaching } from "../prompt-caching.js";
import type { Reasoning } from "../reasoning.js";
import { toWireRequest, type WireRequest, type WireTool } from "../wire.js";
import { isReasoningModel } from "./azure-capabilities.js";
import { chatMessagesOf } from "./azure-messages.js";

/** How the caller bound its tools. */
export interface ToolBinding {
  readonly tool_choice?: unknown;
  readonly parallel_tool_calls?: boolean | undefined;
}

/** What one request to `chat/completions` is made from. */
export interface ChatWireInput {
  readonly provider: string;
  /** The canonical model (`gpt-4.1`): capabilities are told by it, never by the deployment. */
  readonly model: string;
  /** The `model` field the body carries: the deployment, in the modes that name one there; none in `deployments` mode. */
  readonly bodyModel: string | undefined;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly messages: readonly BaseMessage[];
  readonly tools: readonly BindToolsInput[];
  readonly binding: ToolBinding;
  readonly stream: boolean;
}

/** The OpenAI-style `tool_choice` of a binding: a name is the function. */
function toolChoiceOf(choice: unknown): unknown {
  if (choice === "any") return "required";
  if (typeof choice === "string" && !["auto", "none", "required"].includes(choice))
    return { type: "function", function: { name: choice } };
  return choice;
}

/** `prompt_cache_key` and the day's retention, which Azure takes as OpenAI does; none when caching is off. */
function cachingFieldsOf(caching: PromptCaching): Readonly<Record<string, unknown>> {
  // Stryker disable next-line ConditionalExpression,StringLiteral: equivalent: `PromptCaching.off()` carries no key and no retention, so reading them gives the same `{}` (the check narrows the type)
  if (caching.kind === "off") return {};
  return {
    ...(caching.key === undefined ? {} : { prompt_cache_key: caching.key }),
    ...(caching.retention === CacheRetention.OneDay ? { prompt_cache_retention: "24h" } : {}),
  };
}

/** A reasoning model is asked its effort and bounded by `max_completion_tokens`; any other by `max_tokens` and `temperature`. */
function samplingFieldsOf(input: ChatWireInput): Readonly<Record<string, unknown>> {
  if (!isReasoningModel(input.model)) {
    return { max_tokens: input.maxTokens, temperature: input.temperature };
  }
  const { reasoning } = input;
  return {
    max_completion_tokens: input.maxTokens,
    // Stryker disable next-line ConditionalExpression: equivalent: reasoning that is off has no effort, so `kind === "on"` true reads the same (the check narrows the type)
    ...(reasoning.kind === "on" && reasoning.effort !== undefined
      ? { reasoning_effort: reasoning.effort }
      : {}),
  };
}

/**
 * The exact body the API gets (fingerprints hash it): the messages, the tools sorted by name, the sampling
 * and reasoning fields, the cache key, and for a stream `stream_options: { include_usage: true }` so the
 * usage that bills it comes with it.
 */
export function chatBodyOf(input: ChatWireInput): Readonly<Record<string, unknown>> {
  const tools = input.tools.map((tool): WireTool => {
    const { type, function: definition } = convertToOpenAITool(tool);
    return { type, function: definition };
  });
  const choice = toolChoiceOf(input.binding.tool_choice);
  const source: WireRequest = {
    model: input.bodyModel ?? input.model,
    messages: chatMessagesOf(input.messages, input.provider),
    ...(tools.length === 0 ? {} : { tools }),
    ...(tools.length === 0 || choice === undefined ? {} : { tool_choice: choice }),
    ...(tools.length === 0 || input.binding.parallel_tool_calls === undefined
      ? {}
      : { parallel_tool_calls: input.binding.parallel_tool_calls }),
    ...samplingFieldsOf(input),
    ...cachingFieldsOf(input.promptCaching),
    ...(input.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  const { model, ...request } = toWireRequest(source, {
    fields: {},
    cacheMarkers: [],
    // Stryker disable next-line ObjectLiteral,StringLiteral: equivalent: with no cache marker (`cacheMarkers` is empty) no message or tool is stamped with the cache control
    cacheControl: { type: "ephemeral" },
  });
  // `deployments` mode names the model in the URL: a body that names none
  return input.bodyModel === undefined ? request : { model, ...request };
}
