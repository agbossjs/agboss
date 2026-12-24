import { ConfigError } from "../../core/error-families/config-errors.js";
import type { BaseMessage } from "../../langchain-adapter/messages.js";
import { type BindToolsInput, convertToOpenAITool } from "../../langchain-adapter/models.js";
import { CacheRetention, type PromptCaching } from "../prompt-caching.js";
import type { Reasoning } from "../reasoning.js";
import { EPHEMERAL } from "../openai-compatible.provider.js";
import { toWireRequest, type WireRequest, type WireTool } from "../wire.js";
import type { AzureEndpointMode } from "./azure-capabilities.js";
import { chatMessagesOf } from "./azure-messages.js";

/** How the caller bound its tools. */
export interface ToolBinding {
  readonly tool_choice?: unknown;
  readonly parallel_tool_calls?: boolean | undefined;
}

/** What one request to `chat/completions` is made from. */
export interface ChatWireInput {
  readonly provider: string;
  /** The canonical model (`gpt-4.1`): the deployment's, mapped by the driver. */
  readonly model: string;
  /** The `model` field the body carries: the deployment, in the modes that name one there; none in `deployments` mode. */
  readonly bodyModel: string | undefined;
  /** The endpoint's mode: `foundry` bounds an answer by `max_tokens`, the others by `max_completion_tokens`. */
  readonly mode: AzureEndpointMode;
  readonly maxTokens: number;
  /** Set by the use, else none is sent (review 0.1.4 Q2). */
  readonly temperature?: number | undefined;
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

/**
 * `prompt_cache_key` and the day's retention, which Azure takes as OpenAI does; none when caching is off. Azure keeps
 * a cache five minutes or a day: another retention is refused here, never sent as the nearest (review 0.1.4 I-6).
 */
function cachingFieldsOf(caching: PromptCaching): Readonly<Record<string, unknown>> {
  // caching that is off has neither: read as none, with no branch on the kind
  const { key, retention } = { key: undefined, retention: undefined, ...caching };
  if (retention === CacheRetention.OneHour)
    throw new ConfigError.PromptCaching({ message: "Azure OpenAI caches for 5m or 24h, not 1h" });
  return {
    ...(key === undefined ? {} : { prompt_cache_key: key }),
    ...(retention === CacheRetention.OneDay ? { prompt_cache_retention: "24h" } : {}),
  };
}

/**
 * The sampling and reasoning fields, from the use's settings alone — never from a model's name (review 0.1.4 Q2: no
 * table of model families). Reasoning on: its effort as `reasoning_effort`, the answer bounded by
 * `max_completion_tokens`, no `temperature`; a budget is refused here (Azure takes an effort, and a budget is never
 * dropped unsaid). Reasoning off: the answer bounded by `max_completion_tokens` — `max_tokens` in `foundry` mode,
 * whose Model Inference API (2024-05-01-preview) knows no other — and a `temperature` only when one is set. What a
 * model refuses is Azure's to say: an `AzureError` of status 400.
 */
function samplingFieldsOf(input: ChatWireInput): Readonly<Record<string, unknown>> {
  if (input.reasoning.kind === "on") {
    const { effort, budget } = input.reasoning;
    // `Reasoning.on` makes an effort or a budget: one with a budget is refused, one without has its effort
    if (budget !== undefined)
      throw new ConfigError.Reasoning({
        message: "an Azure OpenAI model takes a reasoning effort (and no budget)",
      });
    return { max_completion_tokens: input.maxTokens, reasoning_effort: effort };
  }
  return {
    ...(input.mode === "foundry"
      ? { max_tokens: input.maxTokens }
      : { max_completion_tokens: input.maxTokens }),
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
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
    // no cache marker: no message or tool is stamped with it
    cacheControl: EPHEMERAL,
  });
  // `deployments` mode names the model in the URL: a body that names none
  return input.bodyModel === undefined ? request : { model, ...request };
}
