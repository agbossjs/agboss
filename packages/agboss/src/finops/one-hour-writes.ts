import { ConfigError } from "../core/error-families/config-errors.js";
import type { ModelPrice } from "../models/cost.js";
import type { TokenUsage, UsageCarrier } from "./usage.js";

/** The cache writes of a call kept for an hour: what the message says, never more than it wrote. */
export function oneHourWritesOf(message: UsageCarrier, usage: TokenUsage): number {
  const hour: unknown =
    message.usage_metadata?.input_token_details?.ephemeral_1h_input_tokens ??
    message.response_metadata?.cache_write_1h_input_tokens;
  // what is no finite number (a text, none) is none
  return Number.isFinite(hour) ? Math.min(Math.max(0, Number(hour)), usage.cacheWriteTokens) : 0;
}

/** A call that wrote to the one-hour cache is priced by `cacheWrite1hPerMillion`: with none, it is not guessed. */
export function assertHourPrice(price: ModelPrice, oneHourWrites: number): void {
  if (oneHourWrites > 0 && price.cacheWrite1hPerMillion === undefined)
    throw new ConfigError.ModelCost({
      field: "cacheWrite1hPerMillion",
      message:
        "the call wrote to a cache kept for an hour and its price has no cacheWrite1hPerMillion",
    });
}
