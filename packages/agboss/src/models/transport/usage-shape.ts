import { ConfigError } from "../../core/error-families/config-errors.js";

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

/** Whether `held` (a response, a settled stream result) carries a good `usage`. */
export const holdsUsage = (held: object): boolean => isUsage(Reflect.get(held, "usage"));

/**
 * `held`'s `cost`, checked: a cost that is no amount (NaN, negative, Infinity, not a number) is a call that
 * cannot be accounted — `ConfigError.ModelCost`, the same class for `complete()` and `stream()` — thrown at
 * the transport boundary, before the breaker is told.
 */
export function assertReportedCost(held: object, provider: string, method: string): void {
  if (isReportedCost(Reflect.get(held, "cost"))) return;
  throw new ConfigError.ModelCost({
    field: "cost",
    message: `${provider}: ${method} reported a cost that is no amount (a finite, non-negative number)`,
  });
}

/** Whether `error` is the project's own bug in what its transport answered: no failure of the provider. */
export const isProjectBug = (error: unknown): boolean =>
  error instanceof ConfigError.ModelProvider || error instanceof ConfigError.ModelCost;
