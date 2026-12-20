import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import type { FrameTrace } from "../flow/context/frame-trace.js";
import type { TraceOrigin } from "./trace-origin.js";
import {
  parseTraceparent,
  sanitizeTracestate,
  spanIdOfStep,
  traceIdOfRoot,
} from "./w3c-trace-context.js";

/**
 * The trace one pass of an execution runs in, kept on its `RunContext` (#1611): what a step's own
 * `FrameTrace` is derived from when no span of the framework's own exists (no `tracerProvider`).
 */
export interface PassTrace {
  readonly traceId: string;
  readonly traceFlags: number;
  readonly tracestate?: string | undefined;
  /** Where the pass's trace began: what its root span is started with (a caller's span, its links). */
  readonly origin?: TraceOrigin | undefined;
}

/** The trace a pass runs in: its remote parent's, else one derived from its tree's root. */
export function passTraceOf(rootExecutionId: string, origin: TraceOrigin | undefined): PassTrace {
  const parent = origin?.parent;
  if (parent === undefined)
    return { traceId: traceIdOfRoot(rootExecutionId), traceFlags: 1, origin };
  const parsed = parseTraceparent(parent.traceparent);
  if (parsed === undefined)
    return { traceId: traceIdOfRoot(rootExecutionId), traceFlags: 1, origin };
  const tracestate = sanitizeTracestate(parent.tracestate);
  return { traceId: parsed.traceId, traceFlags: parsed.traceFlags, tracestate, origin };
}

/** What a span's context gives a frame (OpenTelemetry's `SpanContext`, read without loading it). */
interface SpanContextLike {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly traceState?: { serialize(): string } | undefined;
}

/** The emitter's handler in a run's callbacks, told by its name: it has the spans of the runs in flight. */
interface SpanSource {
  readonly name: string;
  spanContextOf(runId: string | undefined): SpanContextLike | undefined;
}

const HANDLER_NAME = "agboss-otel";

const isSpanSource = (handler: unknown): handler is SpanSource =>
  typeof handler === "object" &&
  handler !== null &&
  Reflect.get(handler, "name") === HANDLER_NAME &&
  typeof Reflect.get(handler, "spanContextOf") === "function";

/** The handlers and the run a config's callbacks belong to (LangChain's child callback manager). */
function callbacksOf(config: RunnableConfig | undefined): {
  readonly handlers: readonly unknown[];
  readonly parentRunId: string | undefined;
} {
  const callbacks: unknown = config?.callbacks;
  if (Array.isArray(callbacks)) return { handlers: callbacks as unknown[], parentRunId: undefined };
  if (typeof callbacks !== "object" || callbacks === null)
    // Stryker disable next-line ArrayDeclaration: a stand-in element is no span source (`isSpanSource` refuses a string), as the empty list has none
    return { handlers: [], parentRunId: undefined };
  const handlers: unknown = Reflect.get(callbacks, "handlers");
  const getParent: unknown = Reflect.get(callbacks, "getParentRunId");
  return {
    // Stryker disable next-line ArrayDeclaration: a stand-in element is no span source (`isSpanSource` refuses a string), as the empty list has none
    handlers: Array.isArray(handlers) ? (handlers as unknown[]) : [],
    parentRunId:
      typeof getParent === "function"
        ? (Reflect.apply(getParent, callbacks, []) as string | undefined)
        : undefined,
  };
}

/**
 * The span of the run a config's callbacks belong to, as a frame's trace: the framework's own span
 * when a `tracerProvider` traces the run; `undefined` otherwise (or when its span is gone).
 */
export function liveFrameTraceOf(config: RunnableConfig | undefined): FrameTrace | undefined {
  const { handlers, parentRunId } = callbacksOf(config);
  for (const handler of handlers) {
    if (!isSpanSource(handler)) continue;
    const context = handler.spanContextOf(parentRunId);
    if (context === undefined) continue;
    const tracestate = sanitizeTracestate(context.traceState?.serialize());
    return {
      traceId: context.traceId,
      spanId: context.spanId,
      traceFlags: context.traceFlags,
      ...(tracestate === undefined ? {} : { tracestate }),
    };
  }
  return undefined;
}

/**
 * The trace a step's frame carries (#1611): the framework's own live span when tracing is on, else its
 * pass's trace with the span id derived from the step's idempotency key; none without a pass trace.
 */
export function frameTraceOf(
  config: RunnableConfig | undefined,
  pass: PassTrace | undefined,
  idempotencyKey: string,
): FrameTrace | undefined {
  const live = liveFrameTraceOf(config);
  if (live !== undefined) return live;
  if (pass === undefined) return undefined;
  return {
    traceId: pass.traceId,
    spanId: spanIdOfStep(idempotencyKey),
    traceFlags: pass.traceFlags,
    ...(pass.tracestate === undefined ? {} : { tracestate: pass.tracestate }),
  };
}
