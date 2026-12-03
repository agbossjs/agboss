/**
 * What a transport's `complete()` answer and `stream()` result must hold for the usage a call settles with (#1298):
 * the project's code, so it is checked at run time. A malformed one is the project's bug: a call that recorded NaN
 * tokens, a negative cost or a fraction of a token would corrupt the token caps, the budgets, the shared rate-limit
 * window and the ledger.
 */

/** A token count: a whole, non-negative, safe number — never NaN, Infinity, a fraction, a negative or a text. */
export const isTokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A cost the provider reported: left out, or a finite non-negative amount. */
export const isReportedCost = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/**
 * Whether `usage` counts input and output tokens as token counts, and its cached-token counts — which a
 * JavaScript provider may leave out — are token counts when given.
 */
export function isUsage(usage: unknown): boolean {
  if (typeof usage !== "object" || usage === null) return false;
  return (
    isTokenCount(Reflect.get(usage, "inputTokens")) &&
    isTokenCount(Reflect.get(usage, "outputTokens")) &&
    [Reflect.get(usage, "cacheReadTokens"), Reflect.get(usage, "cacheWriteTokens")].every(
      (count) => count === undefined || isTokenCount(count),
    )
  );
}

/** Whether `held` (a response, a settled stream result) carries a good `usage` and a good `cost`. */
export const holdsUsage = (held: object): boolean =>
  isUsage(Reflect.get(held, "usage")) && isReportedCost(Reflect.get(held, "cost"));
