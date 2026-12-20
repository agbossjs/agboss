import {
  context,
  createTraceState,
  trace,
  type Context,
  type Link,
  type SpanContext,
} from "@opentelemetry/api";
import { LINK_KIND_ATTRIBUTE, type AgbossSpanLink, type TraceOrigin } from "./trace-origin.js";
import { parseTraceparent, sanitizeTracestate } from "./w3c-trace-context.js";

/** A `traceparent` (and `tracestate`) as the remote `SpanContext` OpenTelemetry takes; `undefined` when invalid. */
function remoteSpanContextOf(
  traceparent: string,
  tracestate: string | undefined,
): SpanContext | undefined {
  const parsed = parseTraceparent(traceparent);
  if (parsed === undefined) return undefined;
  const state = sanitizeTracestate(tracestate);
  return {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: parsed.traceFlags,
    isRemote: true,
    ...(state === undefined ? {} : { traceState: createTraceState(state) }),
  };
}

/** The links of a span: each of a valid `traceparent`, with its kind and its numbers as attributes. */
export function otelLinksOf(links: readonly AgbossSpanLink[] | undefined): Link[] {
  const made: Link[] = [];
  for (const link of links ?? []) {
    const linked = remoteSpanContextOf(link.traceparent, link.tracestate);
    if (linked !== undefined)
      made.push({
        context: linked,
        attributes: { [LINK_KIND_ATTRIBUTE]: link.kind, ...link.attributes },
      });
  }
  return made;
}

/** The context a root span starts in: its remote parent when the pass has one, else the active context. */
export function startContextOf(origin: TraceOrigin | undefined): Context {
  const parent =
    origin?.parent === undefined
      ? undefined
      : remoteSpanContextOf(origin.parent.traceparent, origin.parent.tracestate);
  return parent === undefined ? context.active() : trace.setSpanContext(context.active(), parent);
}

/** The `links` a root span starts with (none when its origin has none). */
export const linksOptionOf = (origin: TraceOrigin | undefined): { links?: Link[] } =>
  origin?.links === undefined || origin.links.length === 0
    ? {}
    : { links: otelLinksOf(origin.links) };

/** A function that gives `origin` the first time it is called and nothing after: the root span's. */
export function onceOf(origin: TraceOrigin | undefined): () => TraceOrigin | undefined {
  let isTaken = false;
  return () => {
    const given = isTaken ? undefined : origin;
    isTaken = true;
    return given;
  };
}
