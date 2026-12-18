import type { FrameworkLog } from "../infrastructure/logger.js";

/**
 * A recording that never fails what it measures (#1612): the SDK call runs in a try; the first error
 * of a domain is a warning `metrics.<domain>-uncounted`, the later ones are not repeated.
 */
export function guardedOf(log: FrameworkLog, domain: string): (record: () => void) => void {
  let warned = false;
  return (record) => {
    try {
      record();
    } catch (error) {
      if (warned) return;
      warned = true;
      log.warn(
        `metrics.${domain}-uncounted`,
        `a ${domain} metric was not recorded: ${String(error)}`,
      );
    }
  };
}
