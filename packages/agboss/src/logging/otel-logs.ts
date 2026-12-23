import type { Context } from "@opentelemetry/api";
import type { LogEntry } from "../infrastructure/logger.js";
import { OTEL_SEVERITY } from "./json-logger.js";

/**
 * The OpenTelemetry logs bridge (#1610): every entry the application writes — the framework's and a
 * component's — is also emitted as an OTel `LogRecord` on the provider `createApp({ loggerProvider })`
 * is given. Structural, so `@agboss/core` depends on no `@opentelemetry/api-logs` (a `0.x` package whose
 * versions differ between SDKs): `@opentelemetry/sdk-logs`' `LoggerProvider` satisfies it as it is.
 */

/** What an attribute of a log record holds (`@opentelemetry/api-logs`' `AnyValue`). */
export type OtelAnyValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Uint8Array
  | OtelAnyValue[]
  | { [key: string]: OtelAnyValue };

/** The record an OTel logger is given (the fields `@opentelemetry/api-logs`' `LogRecord` has). */
export interface OtelLogRecord {
  readonly timestamp?: Date | number;
  readonly observedTimestamp?: Date | number;
  readonly severityNumber?: number;
  readonly severityText?: string;
  readonly body?: string;
  readonly attributes?: Record<string, OtelAnyValue>;
  /** An OpenTelemetry `Context` carrying the span context the record belongs to. */
  readonly context?: Context;
}

/** An OTel logger: what `LoggerProvider.getLogger` returns. */
export interface OtelLogger {
  emit(record: OtelLogRecord): void;
}

/** A caller's OTel `LoggerProvider`. */
export interface OtelLoggerProvider {
  getLogger(name: string, version?: string): OtelLogger;
}

/**
 * A provider the application owns: `app.close()` flushes it and shuts it down (a caller's own
 * `LoggerProvider` is only flushed: they shut it down).
 */
export interface LoggingAdapter {
  readonly loggerProvider: OtelLoggerProvider;
  forceFlush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

/** The trace a record is correlated with. */
export interface OtelTrace {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
}

/**
 * What needs `@opentelemetry/api` as a value: the active span, and the `Context` a record is emitted
 * in. The root import loads none of it; `createApp` installs it (`otel-context.ts`) when a
 * `tracerProvider` or a `loggerProvider` is given.
 */
export const otelSeam: {
  activeTrace?: (() => OtelTrace | undefined) | undefined;
  contextOf?: ((trace: OtelTrace) => Context) | undefined;
} = {};

/** Whether the source is an adapter the application owns, not a provider of the caller's. */
export const isLoggingAdapter = (
  source: OtelLoggerProvider | LoggingAdapter,
): source is LoggingAdapter =>
  "loggerProvider" in source && typeof (source as { getLogger?: unknown }).getLogger !== "function";

/** The providers whose failure the process was told of: once each. */
const failedProviders = new WeakSet<object>();

/** Tells the process, once per provider, that it threw; never the entry. */
function warnProviderFailed(provider: object, action: string, error: unknown): void {
  if (failedProviders.has(provider)) return;
  failedProviders.add(provider);
  const reason = error instanceof Error ? error.name : typeof error;
  process.emitWarning(
    `the application's OpenTelemetry loggerProvider threw ${reason} on ${action}: its log records are lost while it throws — said once`,
    { code: "AGBOSS_LOGGER_FAILED" },
  );
}

/** The attributes of an OTel record for an entry: the entry's place under OTel's names, then its own. */
function attributesOf(entry: LogEntry): Record<string, OtelAnyValue> {
  const reserved: Record<string, OtelAnyValue> = {
    "agboss.log.code": entry.code,
    "service.instance.id": entry.instanceId,
    "agboss.build.id": entry.buildId,
    "agboss.tenant.id": entry.tenantId,
    "agboss.root_execution.id": entry.rootExecutionId,
    "agboss.parent_execution.id": entry.parentExecutionId,
    "agboss.run.id": entry.executionId,
    "session.id": entry.threadId,
    "agboss.workflow.name": entry.workflow,
    "agboss.step.node_id": entry.nodeId,
    "agboss.step.visit_number": entry.visitNumber,
    "agboss.step.call_id": entry.callId,
    "agboss.step.item_index": entry.itemIndex,
    "agboss.step.copy_number": entry.copyNumber,
    "agboss.lease.token": entry.leaseToken,
  };
  // the framework's keys last: an application's attribute never takes the place of one
  const merged = {
    ...(entry.attributes as Record<string, OtelAnyValue> | undefined),
    ...reserved,
  };
  return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
}

/** The OTel record of an entry. */
export function otelRecordOf(entry: LogEntry): OtelLogRecord {
  const severity = OTEL_SEVERITY[entry.level];
  const context =
    entry.traceId !== undefined && entry.spanId !== undefined
      ? otelSeam.contextOf?.({
          traceId: entry.traceId,
          spanId: entry.spanId,
          traceFlags: entry.traceFlags ?? 1,
        })
      : undefined;
  return {
    timestamp: entry.time,
    observedTimestamp: entry.time,
    severityNumber: severity.number,
    severityText: severity.text,
    body: entry.message,
    attributes: attributesOf(entry),
    ...(context === undefined ? {} : { context }),
  };
}

/** The application's emitter on its `loggerProvider`: failures isolated, flushed and closed with the app. */
export class OtelLogSink {
  readonly #source: OtelLoggerProvider | LoggingAdapter;
  readonly #provider: OtelLoggerProvider;
  readonly #version: string;
  #logger: OtelLogger | undefined;

  constructor(source: OtelLoggerProvider | LoggingAdapter, version: string) {
    this.#source = source;
    this.#provider = isLoggingAdapter(source) ? source.loggerProvider : source;
    this.#version = version;
  }

  /** Emits one entry; a provider that throws never fails the caller, and the process is told once. */
  emit(entry: LogEntry): void {
    try {
      this.#logger ??= this.#provider.getLogger("@agboss/core", this.#version);
      this.#logger.emit(otelRecordOf(entry));
    } catch (error) {
      warnProviderFailed(this.#provider, `emitting "${entry.code}"`, error);
    }
  }

  /** The provider's pending records sent (`forceFlush`, when it has one). */
  async flush(): Promise<void> {
    try {
      const flushable = this.#source as { forceFlush?: () => Promise<void> };
      await flushable.forceFlush?.();
    } catch (error) {
      warnProviderFailed(this.#provider, "forceFlush", error);
    }
  }

  /** `app.close()`: flushed; an adapter the application owns is shut down too, a caller's provider never. */
  async close(): Promise<void> {
    await this.flush();
    if (!isLoggingAdapter(this.#source)) return;
    try {
      await this.#source.shutdown?.();
    } catch (error) {
      warnProviderFailed(this.#provider, "shutdown", error);
    }
  }
}
