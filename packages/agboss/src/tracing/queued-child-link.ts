import type { ChildPlacement } from "../flow/child-placement.js";
import type { RemoteChildRun } from "../flow/runtime/remote/remote-child-run.js";
import type { ChildIdentityRecord } from "../flow/runtime/child-records.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import type { QueuedChildExecution } from "../infrastructure/child-execution-queue.repository.js";
import type { SpanEmitter } from "./internal-spans.js";
import type { ExecutionTracing } from "./types.js";
import { passTraceOf, type PassTrace } from "./frame-trace-of.js";
import type { AgbossSpanLink, TraceOrigin } from "./trace-origin.js";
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
 * the pause rule instead: the resumed parent's span is its parent, and it is linked to its own pause (`pause-resume`), not to the queue. A run queued before #1611 (or outside a traced step) has none.
 */
export function queuedChildOriginOf(
  launch: QueuedChildTrace | undefined,
  queued: { readonly placement?: ChildPlacement | undefined; readonly queuedAt: Date },
  now: Date,
  isResumed: boolean,
  // Stryker disable next-line ArrayDeclaration: a stand-in element has no `traceparent`, so the filter below drops it as it drops nothing
  pauseLinks: readonly AgbossSpanLink[] = [],
): TraceOrigin | undefined {
  if (launch === undefined) return undefined;
  const parsed = parseTraceparent(launch.traceparent);
  if (parsed === undefined) return undefined;
  const tracestate = sanitizeTracestate(launch.tracestate);
  // a child continued after a pause: the resumed parent's span is its parent, linked to its pause, not to the queue
  if (isResumed) {
    const links = pauseLinks.filter((link) => parseTraceparent(link.traceparent) !== undefined);
    return {
      parent: { traceparent: parsed.traceparent, tracestate },
      ...(links.length === 0 ? {} : { links }),
    };
  }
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

/** The tracing a child's steps make spans with (#1611): the application's emitter, when it has a `tracerProvider`. */
export const emitterOf = (deps: {
  readonly tracing?: ExecutionTracing | undefined;
}): { readonly tracing?: SpanEmitter } =>
  deps.tracing?.emitter === undefined ? {} : { tracing: deps.tracing.emitter };

/** What the trace of a claimed child reads of its run: the launching step's context, its pauses, its tree's root. */
type ClaimedRun = Pick<RemoteChildRun, "traceContext" | "resume" | "pauseLinks"> & {
  readonly initial: { readonly child: Pick<ChildIdentityRecord, "rootExecutionId"> };
};

/** The trace a claimed queued child's steps run in: its launching step's (the worker's clock gives the wait), else its tree's. */
export function claimedPassTraceOf(
  run: ClaimedRun,
  row: QueuedChildExecution,
  clock: Clock | undefined,
): PassTrace {
  const now = (clock ?? systemClock).now();
  const origin = queuedChildOriginOf(
    run.traceContext,
    row,
    now,
    run.resume !== undefined,
    run.pauseLinks,
  );
  return passTraceOf(run.initial.child.rootExecutionId, origin);
}
