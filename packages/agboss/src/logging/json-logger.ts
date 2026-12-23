import { Injectable } from "../components/decorators.js";
import type { Class } from "../components/injection.js";
import { Logger, LogLevel, type LogEntry } from "../infrastructure/logger.js";

/**
 * The cloud log line (#1610): a `Logger` that writes each entry as one line of JSON on standard error
 * — what CloudWatch, Cloud Logging, Datadog and Loki read as a structured record, with the entry's
 * place in the system (instance, build, tenant, execution tree, step, lease) and the trace it belongs
 * to. `JsonLogger.configure({ dialect: "gcp", gcpProjectId })` adds Cloud Logging's own trace keys.
 */

/** The shape of the line: the one every collector reads, or Cloud Logging's with its trace keys. */
export type JsonLogDialect = "standard" | "gcp";

/** What `JsonLogger.configure` takes. */
export interface JsonLoggerOptions {
  /** Default `"standard"`. `"gcp"` adds `logging.googleapis.com/trace`, `spanId` and `trace_sampled`. */
  readonly dialect?: JsonLogDialect;
  /** `projects/<id>/traces/<traceId>` under `"gcp"`; without it the key carries the bare trace id. */
  readonly gcpProjectId?: string;
  /** Where the lines go; default `process.stderr`. */
  readonly stream?: Pick<NodeJS.WritableStream, "write">;
}

/** The OpenTelemetry severity of each level: its text for the line and its number. */
export const OTEL_SEVERITY: Readonly<
  Record<LogLevel, { readonly text: string; readonly number: number }>
> = Object.freeze({
  [LogLevel.Debug]: { text: "DEBUG", number: 5 },
  [LogLevel.Info]: { text: "INFO", number: 9 },
  [LogLevel.Warn]: { text: "WARNING", number: 13 },
  [LogLevel.Error]: { text: "ERROR", number: 17 },
});

/** The optional fields of an entry, in the order the line shows them. */
const PLACE_KEYS = [
  "instanceId",
  "buildId",
  "tenantId",
  "rootExecutionId",
  "parentExecutionId",
  "executionId",
  "threadId",
  "workflow",
  "nodeId",
  "visitNumber",
  "callId",
  "itemIndex",
  "copyNumber",
  "leaseToken",
  "traceId",
  "spanId",
  "traceFlags",
  "attributes",
] as const satisfies readonly (keyof LogEntry)[];

/** W3C `sampled` flag. */
const SAMPLED = 0x01;

/** The record of one entry (`undefined` fields left out). */
export function jsonRecordOf(
  entry: LogEntry,
  options: JsonLoggerOptions = {},
): Record<string, unknown> {
  const severity = OTEL_SEVERITY[entry.level];
  const record: Record<string, unknown> = {
    timestamp: entry.time.toISOString(),
    severity: severity.text,
    severityNumber: severity.number,
    level: entry.level,
    code: entry.code,
    message: entry.message,
  };
  for (const key of PLACE_KEYS) {
    const value = entry[key];
    if (value !== undefined) record[key] = value;
  }
  if (options.dialect === "gcp" && entry.traceId !== undefined) {
    const { gcpProjectId } = options;
    record["logging.googleapis.com/trace"] =
      gcpProjectId === undefined
        ? entry.traceId
        : `projects/${gcpProjectId}/traces/${entry.traceId}`;
    if (entry.spanId !== undefined) record["logging.googleapis.com/spanId"] = entry.spanId;
    record["logging.googleapis.com/trace_sampled"] =
      ((entry.traceFlags ?? 0) & SAMPLED) === SAMPLED;
  }
  return record;
}

/** A line is JSON: a `bigint` is written as its digits, never throws on it. */
const bigintAsText = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? value.toString() : value;

/**
 * Each entry as one line of JSON on standard error: `timestamp`, `severity` (`DEBUG` / `INFO` /
 * `WARNING` / `ERROR`), `severityNumber`, `level`, `code`, `message`, then the fields the entry has.
 */
@Injectable()
export class JsonLogger extends Logger {
  /**
   * A `JsonLogger` with these options, for `@Application({ providers })`:
   * `providers: [JsonLogger.configure({ dialect: "gcp", gcpProjectId: "acme-prod" })]`.
   */
  static configure(options: JsonLoggerOptions): Class<Logger> {
    const frozen = Object.freeze({ ...options });
    @Injectable()
    class ConfiguredJsonLogger extends JsonLogger {
      constructor() {
        super(frozen);
      }
    }
    Object.defineProperty(ConfiguredJsonLogger, "name", { value: "JsonLogger" });
    return ConfiguredJsonLogger;
  }

  readonly #options: JsonLoggerOptions;

  constructor(options: JsonLoggerOptions = {}) {
    super();
    this.#options = options;
  }

  write(entry: LogEntry): void {
    const line = `${JSON.stringify(jsonRecordOf(entry, this.#options), bigintAsText)}\n`;
    (this.#options.stream ?? process.stderr).write(line);
  }
}
