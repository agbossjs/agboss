import type { LogPipeline } from "../logging/log-pipeline.js";
import type { LogEntry, LogMask, Logger } from "../infrastructure/logger.js";

/**
 * A view of the very logger instance with its `write` replaced: its class, its fields and its other
 * methods are the logger's own (`instanceof` and a test's reads of its entries hold). A method runs on
 * the logger itself, so a private field of a project's logger is not missing on the proxy.
 */
export function viewOfLogger(logger: Logger, write: (entry: LogEntry) => void): Logger {
  return new Proxy(logger, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if (property === "write") return write;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * The `Logger` an application's own components get when they inject it (#1301): the instance's
 * logger with every entry through the application's PII mask — a service, an action, a tool or a
 * channel that logs a value never bypasses the policies. A view of the very instance, not a copy.
 *
 * With the instance's `LogPipeline` (#1610) an entry takes the place of the step it is written in
 * (its execution, lease and trace), its message and attributes are masked by the workflow chain's
 * policies — a project's asynchronous detector included — and it is written in the order of the
 * calls. Without one, the message goes through `mask` at each write, so a workflow built after it adds
 * its policies.
 */
export function maskedLoggerOf(logger: Logger, mask: LogMask, pipeline?: LogPipeline): Logger {
  if (pipeline === undefined)
    return viewOfLogger(logger, (entry) => {
      logger.write({ ...entry, message: mask(entry.message) });
    });
  return viewOfLogger(logger, (entry) => {
    const { level, code, message, time, attributes, ...given } = entry;
    pipeline.log({ level, code, message, time, attributes, given });
  });
}
