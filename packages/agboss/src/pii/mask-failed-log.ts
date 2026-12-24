import type { FrameworkLog } from "../infrastructure/logger.js";

/**
 * Says on `log` how many strings of a value a mask gave up on: what is shown as a placeholder is never a silent loss (review 0.1.4). The
 * log is one no policy masks, so a detector that is down is not asked about the very line that says so.
 */
export const maskFailedOn =
  (log: FrameworkLog) =>
  (strings: number): void => {
    log.warn(
      "pii.mask-failed",
      `the PII mask gave up on ${String(strings)} string(s) of a value (a detector threw or ran past its timeout): they are shown as a placeholder`,
    );
  };
