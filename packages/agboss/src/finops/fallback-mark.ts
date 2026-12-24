import { ConfigError } from "../core/error-families/config-errors.js";
import type { EarlierShare, PartialSpend } from "../models/transport/stream-partial.js";
import { usd, type Usd } from "../units/index.js";
import { CostSource } from "./cost-source.js";
import { NO_PROVIDER } from "./no-provider.js";
import { noHourPrice } from "./one-hour-writes.js";
import type { TokenUsage, UsageRecord } from "./usage.js";

/**
 * What a fallback call leaves in the response's `usage` (#202): the model that served it and
 * whether its cost came from the fallback's price table. The cost record reads it, so the call is
 * accounted under the fallback's model and prices — never the primary's.
 */
export interface FallbackMark {
  /** The provider that served the call (its `name`): the record carries it, never the primary's. */
  readonly provider: string | undefined;
  /** What the providers before it spent on the call before they failed (#1399). */
  readonly earlier: readonly EarlierShare[];
  readonly model: string;
  readonly priced: boolean;
  /** The fallback provider has no `cost` (#1313): a call it leaves unpriced is recorded `CostSource.Unpriced`. */
  readonly unpriced: boolean;
  /** The field its price lacks for what the call used: the call is refused, not guessed. */
  readonly missing?: string | undefined;
}

/** The key of the mark in the response's `usage`. */
export const FALLBACK_MARK = "agboss_fallback";

/** The key, in an answer's metadata, of what the retried attempts of the provider that gave it were billed. */
export const RETRIED = "agboss_retried";

/** What the retried attempts of the provider that answered were billed (review 0.1.4 M1). */
export function retriedSpendsOf(
  metadata: Readonly<Record<string, unknown>> | undefined,
): readonly PartialSpend[] {
  const retried = metadata?.[RETRIED];
  return Array.isArray(retried) ? (retried as readonly PartialSpend[]) : [];
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The fallback mark of a model message (`response_metadata.usage`), when a fallback served it. */
export function fallbackMarkOf(
  metadata: Readonly<Record<string, unknown>> | undefined,
): FallbackMark | undefined {
  const usage = metadata?.usage;
  const mark = isRecord(usage) ? usage[FALLBACK_MARK] : undefined;
  if (!isRecord(mark) || typeof mark.model !== "string") return undefined;
  return {
    provider: typeof mark.provider === "string" ? mark.provider : undefined,
    earlier: Array.isArray(mark.earlier) ? (mark.earlier as readonly EarlierShare[]) : [],
    model: mark.model,
    priced: mark.priced === true,
    unpriced: mark.unpriced === true,
    ...(typeof mark.missing === "string" ? { missing: mark.missing } : {}),
  };
}

/** The record of a call a fallback answered: its model, its reported cost, else unpriced (#202, #1313). */
export function fallbackRecordOf(
  caller: string,
  fallback: FallbackMark,
  reported: Usd | undefined,
  made: Pick<UsageRecord, "servedBy" | keyof TokenUsage>,
): UsageRecord {
  const base = {
    caller,
    model: fallback.model,
    ...made,
    provider: fallback.provider ?? NO_PROVIDER,
  };
  if (reported !== undefined) {
    const costSource = fallback.priced ? CostSource.PriceTable : CostSource.Api;
    return { ...base, costUsd: reported, costSource };
  }
  if (fallback.missing !== undefined) throw noHourPrice(fallback.model);
  if (fallback.unpriced) return { ...base, costUsd: usd(0), costSource: CostSource.Unpriced };
  throw new ConfigError.ModelCost({
    model: fallback.model,
    message: `${caller}: fallback model ${fallback.model} — no cost and no price`,
  });
}
