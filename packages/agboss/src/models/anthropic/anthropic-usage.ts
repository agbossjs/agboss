import type { UsageMetadata } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { isTokenCount } from "../transport/usage-shape.js";
import { isRecord } from "./anthropic-types.js";

/**
 * What a call used, as the API reports it and as the ledger counts it. On the wire `input_tokens` is the
 * uncached input alone; the framework's `TokenUsage.inputTokens` includes the cached tokens
 * (`costOf` subtracts them), so the three are added here, once, for every call: streamed or not.
 */

/** A call's usage in the framework's terms. */
export interface CallUsage {
  /** Uncached input + cache reads + cache writes. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** Of the cache writes, those kept for an hour (priced by `cacheWrite1hPerMillion`). */
  readonly cacheWrite1hTokens: number;
}

const missing = (provider: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${provider}: the response carries no usage` });

const bad = (provider: string, field: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({
    message: `${provider}: the response's usage.${field} is not a whole number of tokens from 0`,
  });

/** A count the API may leave out (or send `null`): none is 0; anything else must be a token count. */
function optionalCount(raw: unknown, field: string, provider: string): number {
  if (raw === undefined || raw === null) return 0;
  if (!isTokenCount(raw)) throw bad(provider, field);
  return raw;
}

function requiredCount(raw: unknown, field: string, provider: string): number {
  if (!isTokenCount(raw)) throw bad(provider, field);
  return raw;
}

/** The usage object of a response or of a stream's events, checked: a malformed one is a call that cannot be accounted. */
export function callUsageOf(raw: unknown, provider: string): CallUsage {
  if (!isRecord(raw)) throw missing(provider);
  const read = optionalCount(raw.cache_read_input_tokens, "cache_read_input_tokens", provider);
  const write = optionalCount(
    raw.cache_creation_input_tokens,
    "cache_creation_input_tokens",
    provider,
  );
  const detail = isRecord(raw.cache_creation)
    ? raw.cache_creation.ephemeral_1h_input_tokens
    : undefined;
  const hour = optionalCount(detail, "cache_creation.ephemeral_1h_input_tokens", provider);
  if (hour > write) throw bad(provider, "cache_creation.ephemeral_1h_input_tokens");
  return {
    inputTokens: requiredCount(raw.input_tokens, "input_tokens", provider) + read + write,
    outputTokens: requiredCount(raw.output_tokens, "output_tokens", provider),
    cacheReadTokens: read,
    cacheWriteTokens: write,
    cacheWrite1hTokens: hour,
  };
}

/** The usage as the message carries it (LangChain's `usage_metadata`), with the one-hour writes the price needs. */
export function usageMetadataOf(usage: CallUsage): UsageMetadata {
  const details: Record<string, number> = {
    cache_read: usage.cacheReadTokens,
    cache_creation: usage.cacheWriteTokens,
    ephemeral_1h_input_tokens: usage.cacheWrite1hTokens,
  };
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    input_token_details: details,
  };
}
