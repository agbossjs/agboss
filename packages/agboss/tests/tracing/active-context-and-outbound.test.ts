/**
 * #1611 AC3 — inside a step the active OpenTelemetry span is the step's, `Idempotency.sendOnce` makes a
 * client span (`outbound.<target>.<operation>`, its request masked) and gives `send` the span's `traceparent`
 * and `traceHeaders`; without a `tracerProvider` the ids are derived and no OpenTelemetry module is asked.
 */
import { SpanKind, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Idempotency } from "../../src/index.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { withSpan } from "../../src/tracing/internal-spans.js";
import { parseTraceparent, spanIdOfStep } from "../../src/tracing/w3c-trace-context.js";
import { OutboundCallBoundApplication } from "../app/fixtures/outbound-call-bound.application.js";
import { ChargeWorkflowStart, resetRuns } from "../app/fixtures/outbound-call.workflow.js";
import { PaymentGateway, resetGateway } from "../app/fixtures/payment-gateway.js";
import { execute } from "../helpers/flow.js";
import { testFrame } from "../helpers/frame.js";

const EMAIL = "alice@example.com";

beforeEach(() => {
  resetGateway();
  resetRuns();
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface Seen {
  readonly atSendOnce: string | undefined;
  readonly insideSend: string | undefined;
  readonly traceparent: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Runs the charge workflow on an application traced into `exporter`; what its code saw of the trace. */
async function charged(): Promise<{ seen: Seen; exporter: InMemorySpanExporter }> {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const seen: { -readonly [K in keyof Seen]?: Seen[K] } = {};
  const sendOnce = Idempotency.prototype.sendOnce;
  vi.spyOn(Idempotency.prototype, "sendOnce").mockImplementation(function (this: Idempotency, ...args) {
    seen.atSendOnce = trace.getActiveSpan()?.spanContext().spanId;
    return Reflect.apply(sendOnce, this, args) as never;
  });
  const charge = PaymentGateway.prototype.charge;
  vi.spyOn(PaymentGateway.prototype, "charge").mockImplementation(function (this: PaymentGateway, call) {
    seen.insideSend = trace.getActiveSpan()?.spanContext().spanId;
    seen.traceparent = call.traceparent;
    seen.headers = call.traceHeaders;
    return charge.call(this, call);
  });
  const app = await createTestAppWith(OutboundCallBoundApplication, { tracerProvider: provider });
  await execute(app, ChargeWorkflowStart, { text: `order-7 ${EMAIL}` });
  await app.close();
  return { seen: seen as Seen, exporter };
}

describe("AC3: the active span inside a component, and sendOnce's client span", () => {
  it("trace.getActiveSpan() inside the action (a step span) and inside send (the outbound span) is the AGBoss span", async () => {
    const { seen, exporter } = await charged();
    const spans = exporter.getFinishedSpans();
    const outbound = spans.find((span) => span.name === "outbound.payments.charge");

    expect(outbound?.kind).toBe(SpanKind.CLIENT);
    expect(seen.insideSend).toBe(outbound?.spanContext().spanId);
    const step = spans.find((span) => span.spanContext().spanId === seen.atSendOnce);
    expect(step).toBeDefined();
    expect(outbound?.parentSpanContext?.spanId).toBe(seen.atSendOnce);
    expect(outbound?.spanContext().traceId).toBe(step?.spanContext().traceId);
  });

  it("send gets the span's traceparent and traceHeaders: the id in them is the client span's", async () => {
    const { seen, exporter } = await charged();
    const outbound = exporter.getFinishedSpans().find((span) => span.name === "outbound.payments.charge");

    expect(parseTraceparent(seen.traceparent)?.spanId).toBe(outbound?.spanContext().spanId);
    expect(parseTraceparent(seen.traceparent)?.traceId).toBe(outbound?.spanContext().traceId);
    expect(seen.headers).toEqual({ traceparent: seen.traceparent });
  });

  it("its request is masked by the workflow chain's policies before the span is exported", async () => {
    const { exporter } = await charged();
    const outbound = exporter.getFinishedSpans().find((span) => span.name === "outbound.payments.charge");

    expect(JSON.stringify(outbound?.attributes)).not.toContain(EMAIL);
    expect(outbound?.attributes["agboss.operation"]).toBe("outbound");
    expect(outbound?.attributes["agboss.outbound.attempt"]).toBe(1);
  });
});

describe("AC3: without a tracerProvider the span is derived and nothing of OpenTelemetry is asked", () => {
  it("a span outside a step just runs its work", async () => {
    const result = await withSpan(
      { name: "x", operation: "outbound", kind: "client" },
      (handle) => Promise.resolve(handle.traceparent),
    );

    expect(result).toMatch(/^00-0{32}-0{16}-00$/);
  });

  it("in a frame: the frame's trace id, a span id derived from the step and the name, the headers of both", async () => {
    const base = testFrame();
    const frame = {
      ...base,
      trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", traceFlags: 1, tracestate: "v=1" },
    };

    const handle = await runInFrame(frame, () =>
      withSpan({ name: "outbound.a.b", operation: "outbound", kind: "client" }, (inner) =>
        Promise.resolve(inner),
      ),
    );

    const spanId = spanIdOfStep(frame.step.idempotencyKey, "outbound.a.b");
    expect(handle.traceparent).toBe(`00-${frame.trace.traceId}-${spanId}-01`);
    expect(handle.traceHeaders).toEqual({ traceparent: handle.traceparent, tracestate: "v=1" });
  });

  it("the work sees the span as its frame's trace; the frame outside is the step's", async () => {
    const { currentFrame } = await import("../../src/flow/context/frame.js");
    const frame = testFrame();

    const inside = await runInFrame(frame, () =>
      withSpan({ name: "n", operation: "embeddings", kind: "client" }, () =>
        Promise.resolve(currentFrame()?.trace),
      ),
    );
    const after = await runInFrame(frame, () => Promise.resolve(currentFrame()?.trace));

    expect(inside?.spanId).toBe(spanIdOfStep(frame.step.idempotencyKey, "n"));
    expect(after).toBeUndefined();
  });
});
