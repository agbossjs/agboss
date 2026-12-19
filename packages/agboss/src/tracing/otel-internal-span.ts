import { context, createTraceState, SpanKind, trace, type Span } from "@opentelemetry/api";
import { runInFrame, type FrameSpec } from "../flow/context/frame.js";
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
import { maskedAttributes, recordEnd, textOf } from "./span-values.js";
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

/**
 * The span of a call that is no LangChain run (#1611): started under the frame's span, its input masked by
 * the workflow chain's policies (#1150) before it is set, its output, usage and error recorded the same
 * way, and ended only once all of that settled. The work runs with the span active (OpenTelemetry's
 * context) and as the frame's trace.
 */
export async function runInternalSpan<T>(
  app: AppTrace,
  tracer: ReturnType<AppTrace["provider"]["getTracer"]>,
  frame: FrameSpec,
  spec: InternalSpanSpec,
  work: (handle: SpanHandle) => Promise<T>,
): Promise<T> {
  const chain = chainOfFrame(frame);
  const masks = app.masksOf(chain);
  const parent = parentContextOf(frame.trace);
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
  const open: OpenSpan = { span, ready: Promise.resolve(), masks };
  const settle = (step: () => Promise<void>): void => {
    open.ready = open.ready.then(step).catch(() => undefined);
    app.track(open.ready);
  };
  if (spec.input !== undefined)
    settle(async () => {
      span.setAttributes(await maskedAttributes({ "input.value": textOf(spec.input) }, masks));
    });
  const inner = frameTraceOfSpan(span);
  const end: { output?: unknown; error?: unknown; numbers?: Record<string, number> } = {};
  const handle: SpanHandle = {
    traceparent: formatTraceparent(inner),
    traceHeaders: headersOf({ traceparent: formatTraceparent(inner), tracestate: inner.tracestate }),
    setOutput: (value) => {
      end.output = value;
    },
    setUsage: (usage) => {
      end.numbers = { ...end.numbers, ...numbersOf(usage) };
    },
  };
  try {
    return await context.with(trace.setSpan(parent, span), () =>
      runInFrame({ ...frame, trace: inner }, () => work(handle)),
    );
  } catch (error) {
    end.error = error;
    throw error;
  } finally {
    settle(() => recordEnd(open, end));
    settle(() => {
      span.end();
      return Promise.resolve();
    });
  }
}

/** Runs `work` with `frameTrace` as the active OpenTelemetry span, so `trace.getActiveSpan()` sees it. */
export const bindTrace = <T>(frameTrace: FrameTrace, work: () => T): T =>
  context.with(parentContextOf(frameTrace), work);
