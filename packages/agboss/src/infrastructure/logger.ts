import { asLogLine } from "../app/component-scope.js";
import { inTenantOf } from "../flow/context/tenant-scope.js";
import { Injectable } from "../components/decorators.js";
import type { Milliseconds } from "../units/index.js";
import type { Clock } from "./clock.js";

/**
 * The framework's log (#261): infrastructure like the `Clock` — the contract `Logger`, the built-in
 * `ConsoleLogger` (one line per entry on the process's standard error), your own `extends Logger`
 * listed in `@Application({ providers })`. The framework writes little: once at start what started
 * and the worst case of one call of each start, the startup warnings, and while it runs only
 * problems of the system (`LogLevel.Warn` at risk, `LogLevel.Error` broken), each with its stable
 * `code` and the `executionId` / `tenantId` it is about, for search. One execution's details go to
 * its trace, a tenant's spend to the cost ledger, a rejected execution to the observers.
 */

/** How serious a log entry is. */
export enum LogLevel {
  /** Detail for a developer looking for a cause: off the usual path, never needed in operation. */
  Debug = "debug",
  /** What started (the start log). */
  Info = "info",
  /** The system is at risk: a startup warning, a recovery left to another instance. */
  Warn = "warn",
  /** Something broke: a failed recovery, a failed close, an observer that threw. */
  Error = "error",
}

/** A JSON-safe leaf of a log entry's `attributes` (#1610). */
export type LogAttributePrimitive = string | number | boolean | null;

/** A JSON-safe value of a log entry's `attributes`: primitives, arrays and plain objects of them. */
export type LogAttributeValue =
  | LogAttributePrimitive
  | readonly LogAttributeValue[]
  | { readonly [key: string]: LogAttributeValue };

/** The structured attributes of a log entry: deeply PII-masked and file-redacted before any sink sees them. */
export type LogAttributes = Readonly<Record<string, LogAttributeValue>>;

/** One entry of the log: one event, one line. */
export interface LogEntry {
  readonly level: LogLevel;
  /** A stable identifier for search (`app.started`, `recovery.failed`, `observer.failed`). */
  readonly code: string;
  /** What happened, as a sentence — never a secret, never input values. */
  readonly message: string;
  /** When, from the application's `Clock`. */
  readonly time: Date;
  /** The application instance that wrote it (`applicationContext.instanceId`, #1610). */
  readonly instanceId?: string;
  /** The attested build manifest hash (`StartedBuild.buildId`); omitted when the build is not attested. */
  readonly buildId?: string;
  /** The tenant of that execution. */
  readonly tenantId?: string;
  /** The root of the execution's tree. */
  readonly rootExecutionId?: string;
  /** The execution that launched this one, when it is a child. */
  readonly parentExecutionId?: string;
  /** The execution it is about, when it is about one. */
  readonly executionId?: string;
  readonly threadId?: string;
  /** The workflow's name. */
  readonly workflow?: string;
  /** The node of the step. */
  readonly nodeId?: string;
  readonly visitNumber?: number;
  /** The tool call of the step. */
  readonly callId?: string;
  readonly itemIndex?: number;
  readonly copyNumber?: number;
  /** The token of the lease the step runs under, while it is held and not yielded. */
  readonly leaseToken?: number;
  /** The 32-hex W3C trace id of the active span or frame trace context. */
  readonly traceId?: string;
  /** The 16-hex W3C span id of the active span or frame trace context. */
  readonly spanId?: string;
  /** The W3C trace flags (`1` sampled, `0` not). */
  readonly traceFlags?: number;
  /** Structured attributes, deeply PII-masked. */
  readonly attributes?: LogAttributes;
}

/** The fields of an entry that say where in the system it was written: all of them optional. */
export type LogPlace = Omit<LogEntry, "level" | "code" | "message" | "time" | "attributes">;

/** Where the framework's log entries go: one per application instance. */
export abstract class Logger {
  /** Writes one entry; it must not throw (a failing log never fails an execution). */
  abstract write(entry: LogEntry): void;
}

/** `key=json` for each attribute of an entry; none when it has none. */
const attributesPairsOf = (attributes: LogAttributes | undefined): string[] =>
  attributes === undefined
    ? []
    : Object.entries(attributes).map(([key, value]) => `${key}=${JSON.stringify(value)}`);

/** `15:02:11 INFO  Started job-scout-application 1.0.0 …` (+ `[code] executionId=… tenantId=…`). */
export function formatLogEntry(entry: LogEntry): string {
  const time = entry.time.toISOString().slice(11, 19);
  const level = entry.level.toUpperCase().padEnd(5);
  const ids = [
    ...(entry.level === LogLevel.Info ? [] : [`[${entry.code}]`]),
    ...(entry.executionId === undefined ? [] : [`executionId=${entry.executionId}`]),
    ...(entry.tenantId === undefined ? [] : [`tenantId=${entry.tenantId}`]),
    ...(entry.traceId === undefined ? [] : [`traceId=${entry.traceId}`]),
    ...attributesPairsOf(entry.attributes),
  ];
  return [`${time} ${level} ${entry.message}`, ...ids].join(" ");
}

/** The built-in default: each entry as one line on standard error. */
@Injectable()
export class ConsoleLogger extends Logger {
  write(entry: LogEntry): void {
    process.stderr.write(`${formatLogEntry(entry)}\n`);
  }
}

/** The default of a test's application (`testWith`) that lists no logger: nothing is written. */
@Injectable()
export class SilentLogger extends Logger {
  write(): void {
    // a test reads the log through a `Logger` its application lists
  }
}

/** What an entry is about besides its text. */
export interface LogSubject {
  readonly executionId?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly attributes?: LogAttributes | undefined;
}

/** The framework's side of the log: entries stamped by the application's clock (internal). */
export interface FrameworkLog {
  /** What an earlier entry already said; a log of a test need not have it. */
  debug?(code: string, message: string, subject?: LogSubject): void;
  info(code: string, message: string, subject?: LogSubject): void;
  warn(code: string, message: string, subject?: LogSubject): void;
  error(code: string, message: string, subject?: LogSubject): void;
}

/** A framework log that writes nothing: where a part without a log of its own reports (#633). */
export const SILENT_LOG: FrameworkLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** The ids of an entry, only those it has. */
const idsOf = (subject: LogSubject): Pick<LogEntry, "executionId" | "tenantId" | "attributes"> => ({
  ...(subject.executionId === undefined ? {} : { executionId: subject.executionId }),
  ...(subject.tenantId === undefined ? {} : { tenantId: subject.tenantId }),
  ...(subject.attributes === undefined ? {} : { attributes: subject.attributes }),
});

/** What a log message goes through before the logger (the PII policies' formats, #120 AC7). */
export type LogMask = (message: string) => string;

/**
 * A mask of the framework's lines (an `ObservabilityMask` is one): `text` answers at once, by what is found at once — a policy with a
 * project's detector leaves `MASK_FAILED` there; `value` asks every policy, and may wait.
 */
export interface LineMask {
  text(message: string): string;
  value(message: unknown): Promise<unknown>;
  /** `value` that rejects when a detector failed; absent = `value` cannot. */
  valueOrThrow?(message: unknown): Promise<unknown>;
  /** Whether `text` masks everything `value` does; absent = not known. */
  readonly isSyncOnly?: boolean | undefined;
  /** The longest `value` may wait for a project's detector. */
  readonly detectorTimeout?: Milliseconds | undefined;
}

/** Writes an entry whose message is still to be masked, by each of `masks` in turn, when they answer. */
export type LateWrite = (entry: LogEntry, masks: readonly LineMask[]) => void;

/** The loggers with a queue for a line whose mask may wait: an instance's log pipeline (review 0.1.4). */
const lateWrites = new WeakMap<Logger, LateWrite>();

/** `logger`, whose framework lines may wait for their masks: `write` keeps their order and their bound. */
export function withLateWrite<TLogger extends Logger>(logger: TLogger, write: LateWrite): TLogger {
  lateWrites.set(logger, write);
  return logger;
}

/** The loggers whose failure the process was told of (#825): once each. */
const failedLoggers = new WeakSet<Logger>();

/** Tells the process, once per logger, that it threw: its class and the entry's code, never the line. */
export function warnLoggerFailed(logger: Logger, code: string, error: unknown): void {
  if (failedLoggers.has(logger)) return;
  failedLoggers.add(logger);
  const reason = error instanceof Error ? error.name : typeof error;
  process.emitWarning(
    `the framework's Logger (${logger.constructor.name}) threw ${reason} writing "${code}": its entries are lost while it throws — said once`,
    { code: "AGBOSS_LOGGER_FAILED" },
  );
}

/** What a framework log was made of: a workflow above it adds its mask (`maskedLogOf`). */
interface LogMaking {
  readonly logger: Logger;
  readonly clock: Clock;
  readonly masks: readonly LineMask[];
}

const makings = new WeakMap<FrameworkLog, LogMaking>();

/** Writes one line: at once when every mask answers at once, else where a line may wait — and with no such place by what is found at once. */
function writeLine({ logger, masks }: LogMaking, entry: LogEntry): void {
  const late = masks.every(({ isSyncOnly }) => isSyncOnly === true)
    ? undefined
    : lateWrites.get(logger);
  if (late === undefined)
    logger.write({
      ...entry,
      message: masks.reduce((text, mask) => mask.text(text), entry.message),
    });
  else late(entry, masks);
}

/** The framework's log over a `Logger`, its messages through `masks` in turn; a logger that throws is skipped, and the process told once. */
export function frameworkLogOf(logger: Logger, clock: Clock, ...masks: LineMask[]): FrameworkLog {
  const making: LogMaking = { logger, clock, masks };
  const write = (level: LogLevel, code: string, message: string, subject: LogSubject): void => {
    try {
      const entry = { level, code, message, time: clock.now(), ...idsOf(subject) };
      asLogLine(() => {
        inTenantOf(subject, () => {
          writeLine(making, entry);
        });
      });
    } catch (error) {
      // the log is best effort: an execution never fails because its logger did — but it is said,
      // once per logger, on the process (#825), never swallowed in silence
      warnLoggerFailed(logger, code, error);
    }
  };
  const log: FrameworkLog = {
    debug: (code, message, subject = {}) => {
      write(LogLevel.Debug, code, message, subject);
    },
    info: (code, message, subject = {}) => {
      write(LogLevel.Info, code, message, subject);
    },
    warn: (code, message, subject = {}) => {
      write(LogLevel.Warn, code, message, subject);
    },
    error: (code, message, subject = {}) => {
      write(LogLevel.Error, code, message, subject);
    },
  };
  makings.set(log, making);
  return log;
}

/** `log` with every message through `mask` first, then through its own (#1150). */
export function maskedLogOf(log: FrameworkLog, mask: LineMask): FrameworkLog {
  const making = makings.get(log);
  if (making !== undefined)
    return frameworkLogOf(making.logger, making.clock, mask, ...making.masks);
  return {
    info: (code, message, subject) => {
      log.info(code, mask.text(message), subject);
    },
    warn: (code, message, subject) => {
      log.warn(code, mask.text(message), subject);
    },
    error: (code, message, subject) => {
      log.error(code, mask.text(message), subject);
    },
  };
}
