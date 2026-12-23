import { factOf, failedCallWith } from "../models/transport/failed-call.js";
import type { UsageRecord } from "./usage.js";

/**
 * The record of what a failed embedding call had already been billed (review 0.1.4 I-4): the gateway prices that
 * spend and hands its record on with an error of this call alone (`failed-call.ts`); the one place that reports an
 * embedding's spend takes it from there and rethrows the original failure.
 */

/** This call's own error over `error`, carrying the record of what the failed embedding call spent. */
export const withEmbeddingSpend = (error: unknown, record: UsageRecord): Error =>
  failedCallWith(error, { billed: record });

/** The record a failed embedding call carries. */
export const embeddingSpendOf = (error: unknown): UsageRecord | undefined =>
  factOf(error, "billed");
