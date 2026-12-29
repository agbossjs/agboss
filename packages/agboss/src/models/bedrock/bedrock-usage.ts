import type { UsageMetadata } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { isTokenCount } from "../transport/usage-shape.js";
import { isRecord } from "./bedrock-types.js";

/**
 * What a call used, as Converse reports it and as the ledger counts it. On the wire `inputTokens` is the
 * uncached input alone; the framework's `TokenUsage.inputTokens` includes the cached tokens (`costOf`
 * subtracts them), so the three are added here, once, for every call: streamed or not.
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

const bad = (provider: string, field: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({
    message: `${provider}: the response's usage.${field} is not a whole number of tokens from 0`,
  });

/** A count Converse may leave out: none is 0; anything else must be a token count. */
function optionalCount(raw: unknown, field: string, provider: string): number {
  if (raw === undefined || raw === null) return 0;
  if (!isTokenCount(raw)) throw bad(provider, field);
  return raw;
}

function requiredCount(raw: unknown, field: string, provider: string): number {
  if (!isTokenCount(raw)) throw bad(provider, field);
  return raw;
}

/** The cache writes kept for an hour, of `cacheDetails` (the writes by lifetime). */
function hourWritesOf(details: unknown, provider: string): number {
  if (!Array.isArray(details)) return 0;
  return (details as unknown[])
    .filter(isRecord)
    .filter((detail) => detail.ttl === "1h")
    .reduce(
      (sum, detail) =>
        sum + requiredCount(detail.inputTokens, "cacheDetails.inputTokens", provider),
      0,
    );
}

/** The usage object of a response or of a stream's `metadata` event, checked: a malformed one is a call that cannot be accounted. */
export function callUsageOf(raw: unknown, provider: string): CallUsage {
  if (!isRecord(raw))
    throw new ConfigError.ModelProvider({ message: `${provider}: the response carries no usage` });
  const read = optionalCount(raw.cacheReadInputTokens, "cacheReadInputTokens", provider);
  const write = optionalCount(raw.cacheWriteInputTokens, "cacheWriteInputTokens", provider);
  const hour = hourWritesOf(raw.cacheDetails, provider);
  if (hour > write) throw bad(provider, "cacheDetails.inputTokens");
  return {
    inputTokens: requiredCount(raw.inputTokens, "inputTokens", provider) + read + write,
    outputTokens: requiredCount(raw.outputTokens, "outputTokens", provider),
    cacheReadTokens: read,
    cacheWriteTokens: write,
    cacheWrite1hTokens: hour,
  };
}

/** The usage as the message carries it (LangChain's `usage_metadata`). */
export function usageMetadataOf(usage: CallUsage): UsageMetadata {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    input_token_details: {
      cache_read: usage.cacheReadTokens,
      cache_creation: usage.cacheWriteTokens,
    },
  };
}
