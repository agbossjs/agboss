import type { UsageRecord } from "./usage.js";

/**
 * The record of what a failed embedding call had already been billed (review 0.1.4 I-4): a provider that takes
 * one text a request (Titan, Nova) bills each request it answered before a later one failed. The gateway prices
 * that spend and attaches its record to the error — the error itself stays the original failure — and the one
 * place that reports an embedding's spend takes it from there, once.
 */

const spends = new WeakMap<object, UsageRecord>();

/** `error` carrying the record of what its failed embedding call spent (a non-object is wrapped). */
export function withEmbeddingSpend(error: unknown, record: UsageRecord): unknown {
  const carrier: object =
    typeof error === "object" && error !== null
      ? error
      : new Error(String(error), { cause: error });
  spends.set(carrier, record);
  return carrier;
}

/** The record a failed embedding call carries, taken off it: a second read gives none, so it is reported once. */
export function takenEmbeddingSpendOf(error: unknown): UsageRecord | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const found = spends.get(error);
  spends.delete(error);
  return found;
}
