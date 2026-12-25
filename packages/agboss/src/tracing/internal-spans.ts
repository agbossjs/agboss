import { currentFrame, runInSpanFrame, type FrameSpec } from "../flow/context/frame.js";
import type { FrameTrace } from "../flow/context/frame-trace.js";
import type { AgbossSpanLink } from "./trace-origin.js";
import {
  formatTraceparent,
  spanIdOfStep,
  traceIdOfRoot,
  type W3CTraceContext,
} from "./w3c-trace-context.js";

/** What a framework call is, as a span says it (`agboss.operation`) — beside the LangChain ones (#1611). */
export type AgbossSpanOperation =
  | "decision"
  | "embeddings"
  | "reranker"
  | "channel-interpreter"
  | "pii-detector"
  | "file-transform"
  | "channel"
  | "outbound";

/** What a call that is no LangChain run asks of its span (#1611, #1150). */
export interface InternalSpanSpec {
  /** The span's name, naming the call (`outbound.stripe.payment_intents.create`). */
  readonly name: string;
  readonly operation: AgbossSpanOperation;
  /** `client` for a call that leaves the process, `internal` for one that does not. */
  readonly kind: "internal" | "client";
  /** Counters, enums and names the code chose: never a run's value, so never masked. */
  readonly safeAttributes?: Readonly<Record<string, string | number | boolean>> | undefined;
  /** A run's value (an input, a question): masked by the workflow chain's policies before it is set. */
  readonly input?: unknown;
  readonly links?: readonly AgbossSpanLink[] | undefined;
}

/** What a call may tell its span while it runs, and what it hands a client that sends on (`traceparent`, `traceHeaders`). */
export interface SpanHandle {
  /** The W3C `traceparent` of this span: what an outbound request carries. */
  readonly traceparent: string;
  /** `{ traceparent, tracestate? }` as HTTP headers. */
  readonly traceHeaders: Readonly<Record<string, string>>;
  /** The call's result (masked like its input); never set it from raw bytes of a file or an unmasked text of a detector. */
  setOutput(value: unknown): void;
  /** Tokens and dollars the call spent. */
  setUsage(usage: SpanUsage): void;
}

/** What a call spent (`gen_ai.usage.*`, `agboss.cost.usd`). */
export interface SpanUsage {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly costUsd?: number | undefined;
}

/** What a frame's tracing does for the code inside a step: a span of its own, an OpenTelemetry context for it. */
export interface SpanEmitter {
  span<T>(
    frame: FrameSpec,
    spec: InternalSpanSpec,
    work: (handle: SpanHandle) => Promise<T>,
  ): Promise<T>;
  /** Runs `work` with `trace` as the active OpenTelemetry span (`trace.getActiveSpan()`). */
  bind<T>(trace: FrameTrace, work: () => T): T;
}

/** The headers of a span's trace context. */
export const headersOf = (context: W3CTraceContext): Readonly<Record<string, string>> => ({
  traceparent: context.traceparent,
  ...(context.tracestate === undefined ? {} : { tracestate: context.tracestate }),
});

/** The handle of a span that nothing records (no tracer): it still says where the call is in the trace. */
export function plainHandle(trace: FrameTrace): SpanHandle {
  const context: W3CTraceContext = {
    traceparent: formatTraceparent(trace),
    tracestate: trace.tracestate,
  };
  return {
    traceparent: context.traceparent,
    traceHeaders: headersOf(context),
    setOutput: () => undefined,
    setUsage: () => undefined,
  };
}

/** The id text of a frame's field: a frame a unit runner builds may have none, and a span never fails the call. */
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** How many spans of each name a step has derived: its calls of one name are told apart (#1611 review M-4). */
const derivedIn = new WeakMap<object, Map<string, number>>();

/** The name of the step's next derived span of `name`: the first is `name` itself, the nth is `name#n`. */
function nextNameOf(step: object, name: string): string {
  const counts = derivedIn.get(step) ?? new Map<string, number>();
  derivedIn.set(step, counts);
  const n = counts.get(name) ?? 0;
  counts.set(name, n + 1);
  return n === 0 ? name : `${name}#${String(n)}`;
}

/** The trace a derived span has: its frame's trace id, a span id made of the step and the call's name and number. */
function derivedTraceOf(frame: FrameSpec, name: string): FrameTrace {
  const parent = frame.trace;
  return {
    traceId: parent?.traceId ?? traceIdOfRoot(textOf(frame.execution.executionId)),
    spanId: spanIdOfStep(textOf(frame.step.idempotencyKey), nextNameOf(frame.step, name)),
    traceFlags: parent?.traceFlags ?? 1,
    ...(parent?.tracestate === undefined ? {} : { tracestate: parent.tracestate }),
  };
}

/**
 * A call of the framework that is no LangChain run, as a span of the step it is made in (#1611): masked by
 * the workflow chain's policies before anything reaches a `tracerProvider` (#1150), nested under the step,
 * and running with the span as the frame's trace — so an outbound call made inside it carries its
 * `traceparent`. Outside a step, or with the step's frame closed, `work` just runs. Without a
 * `tracerProvider` the span is a derived one (no OpenTelemetry module loads): only the ids are.
 */
export async function withSpan<T>(
  spec: InternalSpanSpec,
  work: (handle: SpanHandle) => Promise<T>,
): Promise<T> {
  const frame = currentFrame();
  if (frame === undefined || frame.isClosed()) {
    return work(plainHandle({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 }));
  }
  const emitter = frame.execution.tracing;
  if (emitter !== undefined) return emitter.span(frame, spec, work);
  const trace = derivedTraceOf(frame, spec.name);
  return runInSpanFrame({ ...frame, trace }, () => work(plainHandle(trace)));
}
