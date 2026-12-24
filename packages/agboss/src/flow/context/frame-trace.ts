import type { Context } from "@opentelemetry/api";

/**
 * The W3C trace context a step runs under (#1610, #1611): what a log entry written in the step is
 * correlated with, and what a call it makes carries on. `traceId` is 32 hex, `spanId` 16 hex,
 * `traceFlags` the W3C flags byte (`1` sampled); `tracestate` is the sanitized W3C `tracestate`, kept
 * only in memory (never in a store that survives an erasure).
 */
export interface FrameTrace {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly tracestate?: string | undefined;
}

/** The trace a log record is correlated with. */
export interface OtelTrace {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
}

/**
 * What needs `@opentelemetry/api` as a value (#1610): the active span, and the `Context` a record is emitted
 * in. The root import loads none of it; `createApp` installs it (`logging/otel-context.ts`) when a
 * `tracerProvider` or a `loggerProvider` is given.
 */
export const otelSeam: {
  activeTrace?: (() => OtelTrace | undefined) | undefined;
  contextOf?: ((trace: OtelTrace) => Context) | undefined;
} = {};
