import type { AgbossSpanLink, TraceOrigin } from "../tracing/trace-origin.js";
import type { W3CTraceContext } from "../tracing/w3c-trace-context.js";
import type { InboundMesh } from "./inbound-mesh.js";

/**
 * Where the trace of an execution an A2A or MCP request started begins (#1611): the verified caller's
 * span (or a trusting listener's) is the remote parent, `tracestate` and all; any other caller's span is
 * only linked to (`external-caller`, no `tracestate`). The `explicit` origin of the call (its
 * `traceContext` option) wins as the parent: the application's own code chose it.
 */
export function traceOriginOfInbound(
  inbound: InboundMesh | undefined,
  explicit: TraceOrigin | undefined,
): TraceOrigin | undefined {
  if (inbound === undefined) return explicit;
  const parent = explicit?.parent ?? parentOf(inbound);
  const links = [...(explicit?.links ?? []), ...externalLinksOf(inbound)];
  if (parent === undefined && links.length === 0) return undefined;
  return { ...(parent === undefined ? {} : { parent }), ...(links.length === 0 ? {} : { links }) };
}

const parentOf = (inbound: InboundMesh): W3CTraceContext | undefined =>
  inbound.traceparent === undefined
    ? undefined
    : { traceparent: inbound.traceparent, tracestate: inbound.tracestate };

const externalLinksOf = (inbound: InboundMesh): AgbossSpanLink[] =>
  inbound.externalCaller === undefined
    ? []
    : [{ traceparent: inbound.externalCaller, kind: "external-caller" }];
