import { AsyncLocalStorage } from "node:async_hooks";
import { context, createContextKey } from "@opentelemetry/api";

/**
 * The export of spans (#884): what a span processor sends when a span ends or the
 * provider is flushed. An eval attempt blocks every request that is not a `@ModelProvider`'s; its trace is
 * not the application's doing, so it goes out — by this mark of the async context, never by an address.
 */
const spanExports = new AsyncLocalStorage<true>();

/** Runs `work`, and what it starts (a batch processor's timer included), as the export of spans. */
export const asSpanExport = <T>(work: () => T): T => spanExports.run(true, work);

/** `suppressTracing` of `@opentelemetry/core`, by its registered name: the SDK's span processors export under it. */
const SUPPRESSED = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

/**
 * Whether the code running now sends spans: the framework's by the mark above, those of the application's own spans
 * as the OpenTelemetry SDK marks an export. The latter needs the SDK's context manager; without one the export of a span
 * the application ends inside an attempt is refused like any request.
 */
export const isInsideSpanExport = (): boolean =>
  spanExports.getStore() === true || context.active().getValue(SUPPRESSED) === true;
