import type { Clock } from "../infrastructure/clock.js";
import type { LineMask } from "../infrastructure/logger.js";
import { MASK_FAILED } from "../pii/detector-timeout.js";
import { isFailedText, type DetectorWait } from "./detector-wait.js";

/** The line through one mask; a mask that fails, or answers no text, leaves `MASK_FAILED`. */
async function shownBy(mask: LineMask, message: string): Promise<string> {
  try {
    const shown =
      mask.valueOrThrow === undefined
        ? await mask.value(message)
        : await mask.valueOrThrow(message);
    return typeof shown === "string" ? shown : MASK_FAILED;
  } catch {
    return MASK_FAILED;
  }
}

/**
 * A line the framework wrote (`observer.failed`, `recovery.failed`) through its masks in turn, each asking every policy — a project's
 * detector too — within its own bound; one that fails or is paused leaves `MASK_FAILED`, never the line.
 */
export async function maskedLine(
  message: string,
  masks: readonly LineMask[],
  waits: DetectorWait,
  clock: Clock,
): Promise<string> {
  // one paused mask decides the line: no other is asked for nothing
  if (masks.some((mask) => waits.isPaused(clock, mask))) return MASK_FAILED;
  let shown = message;
  for (const mask of masks) {
    const line = shown;
    shown = await waits.answerOf(clock, mask, {
      ask: () => shownBy(mask, line),
      failed: MASK_FAILED,
      hasFailed: isFailedText,
    });
    if (isFailedText(shown)) return MASK_FAILED;
  }
  return shown;
}
