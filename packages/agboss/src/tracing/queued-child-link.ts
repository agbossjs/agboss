import type { ChildPlacement } from "../flow/child-placement.js";
import type { RemoteChildRun } from "../flow/runtime/remote/remote-child-run.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import type { QueuedChildExecution } from "../infrastructure/child-execution-queue.repository.js";
import { passTraceOf, type PassTrace } from "./frame-trace-of.js";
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

/** The trace a claimed queued child's steps run in: its launching step's (the worker's clock gives the wait), else its tree's. */
export function claimedPassTraceOf(
  run: RemoteChildRun,
  row: QueuedChildExecution,
  clock: Clock | undefined,
): PassTrace {
  const now = (clock ?? systemClock).now();
  const origin = queuedChildOriginOf(run.traceContext, row, now, run.resume !== undefined);
  return passTraceOf(run.initial.child.rootExecutionId, origin);
}
