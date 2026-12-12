import type { UsageMetadata } from "@langchain/core/messages";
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

/**
 * What the call used, in the ledger's terms.
 * @throws GeminiUsageError for a report that reads more from the cache than it sent.
 */
export function tokenUsageOf(usage: GeminiUsage): TokenUsage {
  const inputTokens = usage.promptTokenCount ?? 0;
  const cacheReadTokens = usage.cachedContentTokenCount ?? 0;
  if (cacheReadTokens > inputTokens) throw new GeminiUsageError();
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

/** The last number a body names `field`, `undefined` when it names none. */
const lastOf = (text: string, field: string): number | undefined => {
  const matches = [...text.matchAll(new RegExp(`"${field}"\\s*:\\s*(\\d+)`, "g"))];
  const last = matches.at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
};

/**
 * The tokens a Gemini body's usage reports, for the provider's token rate limit: `totalTokenCount`,
 * else the prompt, the candidates and the thinking; 0 when it reports none. Only the tail of the body
 * is read, where its last (running) report is.
 */
export function geminiTokensIn(text: string): number {
  const total = lastOf(text, "totalTokenCount");
  if (total !== undefined) return total;
  return (
    (lastOf(text, "promptTokenCount") ?? 0) +
    (lastOf(text, "candidatesTokenCount") ?? 0) +
    (lastOf(text, "thoughtsTokenCount") ?? 0)
  );
}
