import type { UsageMetadata } from "../../langchain-adapter/messages.js";
import type { TokenUsage } from "../../finops/usage.js";

/**
 * What a Gemini answer used, as its `usageMetadata` says (#1518), in the framework's accounting:
 *
 * - `inputTokens` = `promptTokenCount`, which already includes `cachedContentTokenCount`;
 * - `outputTokens` = `candidatesTokenCount` + `thoughtsTokenCount`: Gemini bills the thinking at the
 *   output price and leaves it out of `candidatesTokenCount`, so a count of the candidates alone would
 *   leave the thinking unbilled;
 * - `cacheReadTokens` = `cachedContentTokenCount`, `cacheWriteTokens` = 0 (the implicit cache is written
 *   for free).
 */
export interface GeminiUsage {
  readonly promptTokenCount?: number | undefined;
  readonly candidatesTokenCount?: number | undefined;
  readonly thoughtsTokenCount?: number | undefined;
  readonly cachedContentTokenCount?: number | undefined;
  readonly totalTokenCount?: number | undefined;
}

/** A usage whose cached tokens are more than its prompt: no call reads more from the cache than it sent. */
export class GeminiUsageError extends Error {
  override name = "GeminiUsageError";

  constructor() {
    super("Gemini API: usageMetadata reports more cached tokens than prompt tokens");
  }
}

/** Whether a usage is one a call can have made: it reads no more from the cache than it sent. */
export const isPossibleUsage = (usage: GeminiUsage): boolean =>
  (usage.cachedContentTokenCount ?? 0) <= (usage.promptTokenCount ?? 0);

/**
 * What the call used, in the ledger's terms.
 * @throws GeminiUsageError for a report that reads more from the cache than it sent.
 */
export function tokenUsageOf(usage: GeminiUsage): TokenUsage {
  if (!isPossibleUsage(usage)) throw new GeminiUsageError();
  const inputTokens = usage.promptTokenCount ?? 0;
  const cacheReadTokens = usage.cachedContentTokenCount ?? 0;
  return {
    inputTokens,
    outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    cacheReadTokens,
    cacheWriteTokens: 0,
  };
}

/** The usage a LangChain message carries: what the cost ledger and the budgets read. */
export function usageMetadataOf(usage: GeminiUsage): UsageMetadata {
  const { inputTokens, outputTokens, cacheReadTokens } = tokenUsageOf(usage);
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    input_token_details: { cache_read: cacheReadTokens, cache_creation: 0 },
    output_token_details: { reasoning: usage.thoughtsTokenCount ?? 0 },
  };
}
