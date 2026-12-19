import type { ChildPlacement } from "../flow/child-placement.js";
import type { TraceOrigin } from "./trace-origin.js";
import { parseTraceparent, sanitizeTracestate } from "./w3c-trace-context.js";

/** What a queued child needs of its launch to continue its parent's trace on any worker (#1611). */
export interface QueuedChildTrace {
  /** The `traceparent` of the launching step. */
  readonly traceparent?: string | undefined;
  /** Its `tracestate`: a queued child belongs to the same application, so it travels with the run (erased with it). */
  readonly tracestate?: string | undefined;
}

/**
 * Where the trace of a claimed queued child begins (#1611): the launching step's span is its remote
 * parent (one waterfall with a `CurrentProcess` child) and a `queued-child` link to it says how long it
 * waited in the queue, on the application's clock. A child continued after a pause (`isResumed`) follows
 * the pause rule instead: a trace of its own. A run queued before #1611 (or outside a traced step) has none.
 */
export function queuedChildOriginOf(
  launch: QueuedChildTrace | undefined,
  queued: { readonly placement?: ChildPlacement | undefined; readonly queuedAt: Date },
  now: Date,
  isResumed: boolean,
): TraceOrigin | undefined {
  const parsed = parseTraceparent(launch?.traceparent);
  if (parsed === undefined || isResumed) return undefined;
  const tracestate = sanitizeTracestate(launch?.tracestate);
  return {
    parent: { traceparent: parsed.traceparent, tracestate },
    links: [
      {
        traceparent: parsed.traceparent,
        tracestate,
        kind: "queued-child",
        attributes: {
          ...(queued.placement === undefined ? {} : { "agboss.queue.placement": queued.placement }),
          "agboss.queue.wait_ms": Math.max(0, now.getTime() - queued.queuedAt.getTime()),
        },
      },
    ],
  };
}
