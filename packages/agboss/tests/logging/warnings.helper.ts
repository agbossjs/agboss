import type { MockInstance } from "vitest";

/** How many times the process was told a log sink failed (`AGBOSS_LOGGER_FAILED`) through a spied `process.emitWarning`. */
export function loggerFailures(warn: MockInstance): number {
  return warn.mock.calls.filter((call: unknown[]) => {
    const [, options] = call;
    return (
      typeof options === "object" &&
      options !== null &&
      (options as { code?: unknown }).code === "AGBOSS_LOGGER_FAILED"
    );
  }).length;
}
