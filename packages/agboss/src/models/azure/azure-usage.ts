import type { UsageMetadata } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { isTokenCount } from "../transport/usage-shape.js";
import { isRecord } from "../calls/event-stream.js";

/**
 * What a call used, as Azure OpenAI reports it: `prompt_tokens` already counts the cached tokens
 * (`prompt_tokens_details.cached_tokens`, the framework's cache read) and `completion_tokens` the
 * reasoning ones (`completion_tokens_details.reasoning_tokens`). The cached count is exact, as reported.
 */

/** A call's usage in the framework's terms. */
export interface CallUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly reasoningTokens: number;
}

const bad = (provider: string, field: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({
    message: `${provider}: the response's usage.${field} is not a whole number of tokens from 0`,
  });

function countOf(raw: unknown, field: string, provider: string, optional: boolean): number {
  if (optional && (raw === undefined || raw === null)) return 0;
  if (!isTokenCount(raw)) throw bad(provider, field);
  return raw;
}

/** The usage object of a response or of a stream's last chunk, checked. */
export function callUsageOf(raw: unknown, provider: string): CallUsage {
  if (!isRecord(raw))
    throw new ConfigError.ModelProvider({ message: `${provider}: the response carries no usage` });
  const prompt = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  const completion = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : {};
  const usage = {
    inputTokens: countOf(raw.prompt_tokens, "prompt_tokens", provider, false),
    outputTokens: countOf(raw.completion_tokens, "completion_tokens", provider, false),
    cacheReadTokens: countOf(
      prompt.cached_tokens,
      "prompt_tokens_details.cached_tokens",
      provider,
      true,
    ),
    reasoningTokens: countOf(
      completion.reasoning_tokens,
      "completion_tokens_details.reasoning_tokens",
      provider,
      true,
    ),
  };
  if (usage.cacheReadTokens > usage.inputTokens)
    throw bad(provider, "prompt_tokens_details.cached_tokens");
  return usage;
}

/** The usage as the message carries it (LangChain's `usage_metadata`). */
export function usageMetadataOf(usage: CallUsage): UsageMetadata {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    input_token_details: { cache_read: usage.cacheReadTokens },
    output_token_details: { reasoning: usage.reasoningTokens },
  };
}
