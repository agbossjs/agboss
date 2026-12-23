import type { LineMask } from "../infrastructure/logger.js";
import { MASK_FAILED } from "../pii/detector-timeout.js";
import { DEFAULT_PII_DETECTOR_TIMEOUT } from "../pii/pii-policy.decorator.js";
import type { Milliseconds } from "../units/index.js";

/**
 * A line the framework wrote (`observer.failed`, `recovery.failed`) through its masks in turn, each asking every policy — a project's
 * detector too; one that fails leaves `MASK_FAILED`, never the line.
 */
export async function maskedLine(message: string, masks: readonly LineMask[]): Promise<string> {
  let shown: unknown = message;
  try {
    for (const mask of masks)
      shown =
        mask.valueOrThrow === undefined ? await mask.value(shown) : await mask.valueOrThrow(shown);
  } catch {
    return MASK_FAILED;
  }
  return typeof shown === "string" ? shown : MASK_FAILED;
}

/** How long a line may wait: each of its masks its detectors' bound, one after the other. */
export const lineTimeoutOf = (masks: readonly LineMask[]): Milliseconds =>
  masks.reduce(
    (sum, { detectorTimeout }) => sum + (detectorTimeout ?? DEFAULT_PII_DETECTOR_TIMEOUT),
    0,
  ) as Milliseconds;
