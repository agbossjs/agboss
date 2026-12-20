/**
 * #1611 AC4 — the calls of the framework that are no LangChain run emit spans masked by the workflow
 * chain's policies BEFORE they reach a provider (#1150): an external processor sees a span at its start, at
 * each attribute and at its end, and none of those holds a masked value; a mask that fails leaves
 * `MASK_FAILED`; the PII detector's span never holds its text, a file transform's never its bytes.
 */
import { SpanKind } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type Span,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { modelDetectionOf } from "../../src/pii/detectors/model.js";
import { PiiKind } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { unitChatSettings } from "../../src/testing/units/unit-models.js";
import { MASK_FAILED } from "../../src/tracing/app-trace.js";
import { withSpan } from "../../src/tracing/internal-spans.js";
import { tracingOf } from "../../src/tracing/index.js";
import type { TraceMask } from "../../src/tracing/types.js";
import {
  ListingApplication,
  managerFlow,
  resetAsked,
} from "../flow/fixtures/list-pauses.fixture.js";
import { execute } from "../helpers/flow.js";
import { testFrame } from "../helpers/frame.js";
import { fakeChatFactory } from "../helpers.js";

const SECRET = "SECRET-4711";

/** A processor that keeps what a backend could read of a span, at its start and at its end. */
class Spy implements SpanProcessor {
  readonly seen: string[] = [];
  private snapshot(span: ReadableSpan | Span): string {
    return JSON.stringify({ n: span.name, a: span.attributes, e: span.events, s: span.status });
  }
  onStart(span: Span): void {
    this.seen.push(this.snapshot(span));
  }
  onEnd(span: ReadableSpan): void {
    this.seen.push(this.snapshot(span));
  }
  forceFlush = (): Promise<void> => Promise.resolve();
  shutdown = (): Promise<void> => Promise.resolve();
}

const hiding: TraceMask = {
  traceData: (data) =>
    Promise.resolve(typeof data === "string" ? data.replaceAll(SECRET, "<secret>") : data),
};
const failing: TraceMask = { traceData: () => Promise.reject(new Error("the mask failed")) };

/** A frame whose execution traces into a provider, masked by `mask`. */
async function traced(mask: TraceMask | undefined) {
  const exporter = new InMemorySpanExporter();
  const spy = new Spy();
  const provider = new BasicTracerProvider({
    spanProcessors: [spy, new SimpleSpanProcessor(exporter)],
  });
  const base = testFrame();
  const tracing = await tracingOf(provider, mask, {
    workflow: base.execution.workflow.name,
    owner: {},
  });
  if (tracing === undefined) throw new Error("no tracing");
  const frame: FrameSpec = {
    ...base,
    execution: { ...base.execution, tracing: tracing.emitter },
    trace: {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: 1,
    },
  };
  const everything = (): string =>
    [
      ...spy.seen,
      ...exporter
        .getFinishedSpans()
        .map((s) => JSON.stringify([s.name, s.attributes, s.events, s.status])),
    ].join("\n");
  return { frame, tracing, exporter, everything };
}

describe("AC4: an internal call's span is masked before the provider sees it", () => {
  it("its input, output and error are masked at every moment a processor can read them", async () => {
    const { frame, tracing, exporter, everything } = await traced(hiding);

    await runInFrame(frame, () =>
      withSpan(
        { name: "decide:judge", operation: "decision", kind: "client", input: `about ${SECRET}` },
        (span) => {
          span.setOutput({ answer: SECRET });
          span.setUsage({ inputTokens: 12, outputTokens: 3, costUsd: 0.5 });
          return Promise.resolve();
        },
      ),
    );
    await runInFrame(frame, () =>
      withSpan({ name: "decide:fail", operation: "decision", kind: "client" }, () =>
        Promise.reject(new Error(`failed for ${SECRET}`)),
      ),
    ).catch(() => undefined);
    await tracing.close();

    expect(everything()).not.toContain(SECRET);
    expect(everything()).toContain("<secret>");
    const spans = exporter.getFinishedSpans();
    const done = spans.find((span) => span.name === "decide:judge");
    expect(done?.kind).toBe(SpanKind.CLIENT);
    expect(done?.attributes).toMatchObject({
      "agboss.operation": "decision",
      "input.value": "about <secret>",
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 3,
      "agboss.cost.usd": 0.5,
    });
    expect(done?.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
    expect(spans.find((span) => span.name === "decide:fail")?.status.code).toBe(2);
  });

  it("a mask that fails leaves MASK_FAILED, never the value", async () => {
    const { frame, tracing, exporter, everything } = await traced(failing);

    await runInFrame(frame, () =>
      withSpan({ name: "embed", operation: "embeddings", kind: "client", input: SECRET }, () =>
        Promise.resolve(),
      ),
    );
    await tracing.close();

    expect(everything()).not.toContain(SECRET);
    expect(exporter.getFinishedSpans()[0]?.attributes["input.value"]).toBe(MASK_FAILED);
  });

  it("a span with no input leaves out every value: only what the code set as safe", async () => {
    const { frame, tracing, exporter } = await traced(hiding);

    await runInFrame(frame, () =>
      withSpan(
        {
          name: "file-transcriber",
          operation: "file-transform",
          kind: "client",
          safeAttributes: { "agboss.file.media_type": "image/png", "agboss.file.bytes": 5 },
        },
        () => Promise.resolve(),
      ),
    );
    await tracing.close();

    const [span] = exporter.getFinishedSpans();
    expect(Object.keys(span?.attributes ?? {}).sort()).toEqual([
      "agboss.file.bytes",
      "agboss.file.media_type",
      "agboss.operation",
      "agboss.workflow.chain",
      "agboss.workflow.name",
    ]);
  });
});

describe("AC4: the PII detector's span never holds its text", () => {
  it("only the policy, the kinds searched, the text's length and the count found", async () => {
    const { frame, tracing, exporter, everything } = await traced(hiding);
    const settings = unitChatSettings("acme/detector");
    const model = fakeChatFactory({
      [settings.model]: [JSON.stringify({ found: [{ text: SECRET, kind: "email" }] })],
    })(settings);
    const detect = modelDetectionOf("names-pii-policy", { model, settings });

    const text = `write to ${SECRET} now`;
    await runInFrame(frame, () => detect(text, [PiiKind.Email]));
    await tracing.close();

    expect(everything()).not.toContain(SECRET);
    expect(everything()).not.toContain("write to");
    const span = exporter
      .getFinishedSpans()
      .find((s) => s.name === "pii-detector:names-pii-policy");
    expect(span?.attributes).toMatchObject({
      "agboss.operation": "pii-detector",
      "agboss.pii.policy": "names-pii-policy",
      "agboss.pii.kinds": "email",
      "agboss.pii.chars": text.length,
      "output.value": '{"matchedCount":1}',
    });
  });
});

describe("AC4: a channel's send is a client span of the step that paused", () => {
  it("channel.<name>.send, under a traced run", async () => {
    resetAsked();
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const app = await createTestAppWith(ListingApplication, { tracerProvider: provider });

    const paused = await execute(
      app,
      managerFlow.start,
      { orderId: "a", note: "n" },
      { threadId: "ch-1" },
    );
    await app.close();

    expect(paused.status).toBe(ExecutionStatus.Paused);
    const send = exporter
      .getFinishedSpans()
      .find((span) => span.name === "channel.list-manager-channel.send");
    expect(send?.kind).toBe(SpanKind.CLIENT);
    expect(send?.attributes["agboss.operation"]).toBe("channel");
    const roots = new Set(exporter.getFinishedSpans().map((span) => span.spanContext().traceId));
    expect(roots.size).toBe(1);
  });
});
