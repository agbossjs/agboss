import {
  context,
  createTraceState,
  SpanKind,
  trace,
  type Context,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { runInSpanFrame, type FrameSpec } from "../flow/context/frame.js";
import type { FrameTrace } from "../flow/context/frame-trace.js";
import type { AppTrace, OpenSpan } from "./app-trace.js";
import {
  headersOf,
  type InternalSpanSpec,
  type SpanHandle,
  type SpanUsage,
} from "./internal-spans.js";
import { otelLinksOf } from "./otel-origin.js";
import { chainOfFrame } from "./workflow-chain.js";
import { endSpan, settleSpan } from "./span-end.js";
import { knownIn } from "./span-known.js";
import { maskedAttributes, textOf } from "./span-values.js";
import { formatTraceparent } from "./w3c-trace-context.js";
import { WORKFLOW_ATTRIBUTE, WORKFLOW_CHAIN_ATTRIBUTE, OPERATION } from "./otel-handler.js";

/** A frame's trace as the span context a child span starts under. */
const parentContextOf = (frameTrace: FrameTrace | undefined) =>
  frameTrace === undefined
    ? context.active()
    : trace.setSpanContext(context.active(), {
        traceId: frameTrace.traceId,
        spanId: frameTrace.spanId,
        traceFlags: frameTrace.traceFlags,
        ...(frameTrace.tracestate === undefined
          ? {}
          : { traceState: createTraceState(frameTrace.tracestate) }),
      });

/** The frame trace a started span gives the code inside it. */
function frameTraceOfSpan(span: Span): FrameTrace {
  const { traceId, spanId, traceFlags, traceState } = span.spanContext();
  const tracestate = traceState?.serialize();
  return {
    traceId,
    spanId,
    traceFlags,
    ...(tracestate === undefined || tracestate === "" ? {} : { tracestate }),
  };
}

/** The numbers a call spent, as span attributes. */
const numbersOf = (usage: SpanUsage): Record<string, number> => ({
  ...(usage.inputTokens === undefined ? {} : { "gen_ai.usage.input_tokens": usage.inputTokens }),
  ...(usage.outputTokens === undefined ? {} : { "gen_ai.usage.output_tokens": usage.outputTokens }),
  ...(usage.costUsd === undefined ? {} : { "agboss.cost.usd": usage.costUsd }),
});

/** What a call tells its span while it runs, kept until the span ends. */
interface Told {
  output?: unknown;
  error?: unknown;
  numbers?: Record<string, number>;
}

/** The handle a call gets: where it is in the trace, and what it may tell its span. */
function handleOf(inner: FrameTrace, told: Told): SpanHandle {
  const traceparent = formatTraceparent(inner);
  return {
    traceparent,
    traceHeaders: headersOf({ traceparent, tracestate: inner.tracestate }),
    setOutput: (value) => {
      told.output = value;
    },
    setUsage: (usage) => {
      told.numbers = { ...told.numbers, ...numbersOf(usage) };
    },
  };
}

/** The span a call starts under `parent`, with the masks of its frame's workflow chain (#1150). */
function startedSpan(
  app: AppTrace,
  tracer: Tracer,
  frame: FrameSpec,
  spec: InternalSpanSpec,
  parent: Context,
): OpenSpan {
  const chain = chainOfFrame(frame);
  const span = tracer.startSpan(
    spec.name,
    {
      kind: spec.kind === "client" ? SpanKind.CLIENT : SpanKind.INTERNAL,
      links: otelLinksOf(spec.links),
      attributes: {
        ...spec.safeAttributes,
        [OPERATION]: spec.operation,
        [WORKFLOW_ATTRIBUTE]: frame.execution.workflow.name,
        [WORKFLOW_CHAIN_ATTRIBUTE]: JSON.stringify(chain),
      },
    },
    parent,
  );
  const { tenant, values: execution } = frame.execution;
  const contexts = { tenant: Object.fromEntries(Object.entries(tenant)), execution };
  const masks = app.masksOf(chain, contexts);
  const around = app.live.get(frame.trace?.spanId ?? "");
  const open = {
    ...{ span, masks, ready: Promise.resolve() },
    known: knownIn(around, masks, spec.input),
  };
  app.live.set(span.spanContext().spanId, open);
  return open;
}

/**
 * The span of a call that is no LangChain run (#1611): started under the frame's span, its input masked by
 * the workflow chain's policies (#1150) before it is set, its output, usage and error recorded the same
 * way, and ended only once all of that settled. The work runs with the span active (OpenTelemetry's
 * context) and as the frame's trace.
 */
export async function runInternalSpan<T>(
  app: AppTrace,
  tracer: Tracer,
  frame: FrameSpec,
  spec: InternalSpanSpec,
  work: (handle: SpanHandle) => Promise<T>,
): Promise<T> {
  const parent = parentContextOf(frame.trace);
  const open = startedSpan(app, tracer, frame, spec, parent);
  if (spec.input !== undefined)
    settleSpan(app, open, async () => {
      const texts = { "input.value": textOf(spec.input) };
      open.span.setAttributes(await maskedAttributes(texts, open.masks, open.known));
    });
  const inner = frameTraceOfSpan(open.span);
  const told: Told = {};
  try {
    return await context.with(trace.setSpan(parent, open.span), () =>
      runInSpanFrame({ ...frame, trace: inner }, () => work(handleOf(inner, told))),
    );
  } catch (error) {
    told.error = error;
    throw error;
  } finally {
    endSpan(app, open, told);
  }
}

/** Runs `work` with `frameTrace` as the active OpenTelemetry span, so `trace.getActiveSpan()` sees it. */
export const bindTrace = <T>(frameTrace: FrameTrace, work: () => T): T =>
  context.with(parentContextOf(frameTrace), work);
