import { context, isSpanContextValid, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { otelSeam } from "./otel-logs.js";

/**
 * The part of the OpenTelemetry logs bridge that needs `@opentelemetry/api` as a value (#1610): the
 * span active where a log call is made, and the `Context` a record is emitted in so an SDK fills its
 * `spanContext`. Loaded by `createApp` only when a `tracerProvider` or a `loggerProvider` is given —
 * the root import loads no `@opentelemetry/*` module.
 */
export function installOtelContext(): void {
  otelSeam.activeTrace = () => {
    const span = trace.getSpan(context.active())?.spanContext();
    return span === undefined || !isSpanContextValid(span)
      ? undefined
      : { traceId: span.traceId, spanId: span.spanId, traceFlags: span.traceFlags };
  };
  otelSeam.contextOf = ({ traceId, spanId, traceFlags }) =>
    trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags, isRemote: false });
}
