/**
 * #1611 AC1 — the trace of a caller continues across a queue and the mesh (A2A, MCP): a verified peer's
 * span (or a trusting listener's) is the remote parent, any other caller's is only linked to, and a
 * trace context that is no trace context is ignored, never an error.
 */
import { SpanKind } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { traceOriginOfInbound } from "../../src/mesh/inbound-trace.js";
import { inboundMeshOfRequest } from "../../src/mesh/mesh-admission.js";
import { outboundMeshOfHash } from "../../src/mesh/outbound-mesh.js";
import { rememberContextMeshSettings } from "../../src/mesh/mesh-settings.js";
import { tracingOf } from "../../src/tracing/index.js";
import type { TraceOrigin } from "../../src/tracing/trace-origin.js";
import { queuedChildOriginOf } from "../../src/tracing/queued-child-link.js";
import { passTraceOf, frameTraceOf } from "../../src/tracing/frame-trace-of.js";
import { spanIdOfStep, traceIdOfRoot } from "../../src/tracing/w3c-trace-context.js";
import { VirtualClock } from "../../src/testing/index.js";
import { testFrame } from "../helpers/frame.js";
import { call } from "./callbacks.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
const PARENT = `00-${TRACE}-${SPAN}-01`;
const STATE = "vendor=opaque,other=1";
const ENVELOPE = { callChain: [{ application: "caller", start: "s", executionId: "e1" }] } as never;

describe("AC1: a verified @Mesh peer's span is the remote parent, tracestate and all", () => {
  it("A2A and MCP: the verified peer's traceparent and tracestate are the receiver's parent", () => {
    const inbound = inboundMeshOfRequest(ENVELOPE, PARENT, "peer-a", { tracestate: STATE });

    expect(inbound).toMatchObject({ traceId: TRACE, traceparent: PARENT, tracestate: STATE });
    expect(inbound?.externalCaller).toBeUndefined();
    expect(traceOriginOfInbound(inbound, undefined)).toEqual({
      parent: { traceparent: PARENT, tracestate: STATE },
    });
  });

  it("a listener with trustIncomingTraceContext adopts an unverified caller's span as the parent", () => {
    const inbound = inboundMeshOfRequest(undefined, PARENT, undefined, {
      tracestate: STATE,
      trustIncoming: true,
    });

    expect(traceOriginOfInbound(inbound, undefined)?.parent).toEqual({
      traceparent: PARENT,
      tracestate: STATE,
    });
  });

  it("the call's own traceContext option wins over the caller's as the parent", () => {
    const own = { traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` };
    const inbound = inboundMeshOfRequest(ENVELOPE, PARENT, "peer-a", {});

    expect(traceOriginOfInbound(inbound, { parent: own })?.parent).toEqual(own);
  });
});

describe("AC1: an unverified external caller is linked to, never joined", () => {
  it("starts no parent, drops tracestate and links the caller's span as external-caller", () => {
    const inbound = inboundMeshOfRequest(undefined, PARENT, undefined, { tracestate: STATE });

    expect(inbound).toEqual({ chain: [], externalCaller: PARENT });
    expect(traceOriginOfInbound(inbound, undefined)).toEqual({
      links: [{ traceparent: PARENT, kind: "external-caller" }],
    });
  });

  it("a signed envelope of another issuer than the caller does not make the caller a peer", () => {
    const inbound = inboundMeshOfRequest(ENVELOPE, PARENT, undefined, { tracestate: STATE });

    expect(inbound?.traceparent).toBeUndefined();
    expect(inbound?.externalCaller).toBe(PARENT);
  });
});

describe("AC1: a malformed incoming traceparent is ignored with a fresh trace, never an error", () => {
  it.each([
    ["version ff", `ff-${TRACE}-${SPAN}-01`],
    ["an all-zero trace id", `00-${"0".repeat(32)}-${SPAN}-01`],
    ["upper case", PARENT.toUpperCase()],
    ["an extra segment", `${PARENT}-00`],
    ["a number", 5],
    ["nothing", undefined],
  ])("%s: no trace, no link", (_name, value) => {
    for (const trusted of [true, false]) {
      const inbound = inboundMeshOfRequest(undefined, value, undefined, { trustIncoming: trusted });
      expect(inbound).toBeUndefined();
      expect(traceOriginOfInbound(inbound, undefined)).toBeUndefined();
    }
  });

  it("a hostile tracestate is dropped, the valid traceparent is kept", () => {
    const hostile = `${"k=v,".repeat(40)}bad member,UPPER=1,\u0007=x`;
    const inbound = inboundMeshOfRequest(ENVELOPE, PARENT, "peer-a", { tracestate: hostile });

    expect(inbound?.traceparent).toBe(PARENT);
    expect((inbound?.tracestate ?? "").split(",").length).toBeLessThanOrEqual(32);
    expect(inbound?.tracestate).not.toContain("UPPER");
    expect(inbound?.tracestate).not.toContain("\u0007");
  });
});

describe("AC1: an outbound call carries the calling step's real span", () => {
  const NOW = new Date("2026-12-19T10:00:00.000Z");
  function frameWith(trace: FrameSpec["trace"]): FrameSpec {
    const base = testFrame();
    rememberContextMeshSettings(base.execution.tenant.application, {
      clock: new VirtualClock(NOW),
      keys: { signingKey: undefined, peers: new Map() },
      peers: new Map(),
      envelopeTtl: 60_000,
    } as never);
    const execution = {
      ...base.execution,
      executionId: "root-exec",
      mesh: { chain: [{ application: "caller", start: "s", executionId: "e1" }] },
    } as FrameSpec["execution"];
    return { ...base, execution, trace };
  }
  const sent = (frame: FrameSpec) =>
    runInFrame(frame, () => Promise.resolve(outboundMeshOfHash("sha256:abc")));

  it("sends the frame's traceparent and tracestate (the active span's, with a tracerProvider)", async () => {
    const out = await sent(
      frameWith({ traceId: TRACE, spanId: SPAN, traceFlags: 1, tracestate: STATE }),
    );

    expect(out?.traceparent).toBe(PARENT);
    expect(out?.tracestate).toBe(STATE);
  });

  it("keeps the sampled flag of the span, not a fixed 01", async () => {
    const out = await sent(frameWith({ traceId: TRACE, spanId: SPAN, traceFlags: 0 }));

    expect(out?.traceparent).toBe(`00-${TRACE}-${SPAN}-00`);
    expect(out?.tracestate).toBeUndefined();
  });

  it("without a tracerProvider the span is derived from the tree and the step, loading no OpenTelemetry", async () => {
    const frame = frameWith(undefined);
    const out = await sent(frame);

    expect(out?.traceparent).toBe(
      `00-${traceIdOfRoot("root-exec")}-${spanIdOfStep(frame.step.idempotencyKey)}-01`,
    );
  });

  it("without a tracerProvider a caller's traceContext is passed on: the pass trace is its parent's", () => {
    const pass = passTraceOf("root-exec", { parent: { traceparent: PARENT, tracestate: STATE } });
    const trace = frameTraceOf(undefined, pass, "step-key");

    expect(trace).toEqual({
      traceId: TRACE,
      spanId: spanIdOfStep("step-key"),
      traceFlags: 1,
      tracestate: STATE,
    });
  });

  it("a traceContext that is invalid is ignored: the pass starts a trace of its own", () => {
    const pass = passTraceOf("root-exec", { parent: { traceparent: "garbage" } });

    expect(pass.traceId).toBe(traceIdOfRoot("root-exec"));
  });
});

describe("AC1: a queued child continues the launching step's trace and links to it", () => {
  const queuedAt = new Date("2026-12-19T10:00:00.000Z");
  const launch = { traceparent: PARENT, tracestate: STATE };

  it.each([ChildPlacement.AnyWorker, ChildPlacement.OtherWorker, ChildPlacement.IsolatedWorker])(
    "%s: the parent is the launching span, the queued-child link carries the placement and the wait on the clock",
    (placement) => {
      const now = new Date(queuedAt.getTime() + 1_500);

      const origin = queuedChildOriginOf(launch, { placement, queuedAt }, now, false);

      expect(origin?.parent).toEqual({ traceparent: PARENT, tracestate: STATE });
      expect(origin?.links).toEqual([
        {
          traceparent: PARENT,
          tracestate: STATE,
          kind: "queued-child",
          attributes: { "agboss.queue.placement": placement, "agboss.queue.wait_ms": 1_500 },
        },
      ]);
    },
  );

  it("a wait is never negative, when the clocks of two instances disagree", () => {
    const origin = queuedChildOriginOf(
      launch,
      { queuedAt: new Date(queuedAt.getTime() + 5_000) },
      queuedAt,
      false,
    );

    expect(origin?.links?.[0]?.attributes?.["agboss.queue.wait_ms"]).toBe(0);
  });

  it("a child re-queued by a resume: the resumed parent's span is its parent, linked to its pause, never to the queue", () => {
    const pauseLink = {
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      kind: "pause-resume" as const,
      attributes: { "agboss.pause.wait_ms": 7 },
    };
    const origin = queuedChildOriginOf(launch, { queuedAt }, queuedAt, true, [
      pauseLink,
      { ...pauseLink, traceparent: "garbage" },
    ]);

    expect(origin?.parent).toEqual({ traceparent: PARENT, tracestate: STATE });
    expect(origin?.links).toEqual([pauseLink]);
  });

  it("a child re-queued by a resume with no pause link has only its parent", () => {
    expect(queuedChildOriginOf(launch, { queuedAt }, queuedAt, true)).toEqual({
      parent: { traceparent: PARENT, tracestate: STATE },
    });
  });

  it("a run queued before #1611 (no traceContext), or with a broken one, has none: N-1 rolling deploy", () => {
    expect(queuedChildOriginOf(undefined, { queuedAt }, queuedAt, false)).toBeUndefined();
    expect(
      queuedChildOriginOf({ traceparent: "nope" }, { queuedAt }, queuedAt, false),
    ).toBeUndefined();
  });
});

describe("AC1: the spans a tracerProvider exports carry the parent and the links", () => {
  const run = { bundle: "root", threadId: "t-1", runId: "run-1", tenantId: "acme" };
  async function exported(origin: TraceOrigin | undefined) {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const tracing = await tracingOf(provider, undefined, { workflow: "root", owner: {} });
    const [handler] = tracing?.callbacks({ ...run, origin }) ?? [];
    if (handler === undefined) throw new Error("no tracing");
    const meta = { workflowName: "root", workflowChain: JSON.stringify(["root"]) };
    call(
      handler,
      "handleChainStart",
      { id: ["Chain"] },
      {},
      "r1",
      undefined,
      [],
      meta,
      "chain",
      "root",
    );
    call(handler, "handleChainStart", { id: ["Chain"] }, {}, "r2", "r1", [], meta, "chain", "step");
    call(handler, "handleChainEnd", {}, "r2");
    call(handler, "handleChainEnd", {}, "r1");
    await tracing?.close();
    return exporter.getFinishedSpans();
  }

  const named = (spans: readonly ReadableSpan[], name: string): ReadableSpan => {
    const found = spans.find((span) => span.name === name);
    if (found === undefined) throw new Error(`no span ${name}`);
    return found;
  };

  it("a remote parent: the root span has the caller's trace id, the caller's span as its parent, and tracestate", async () => {
    const spans = await exported({ parent: { traceparent: PARENT, tracestate: STATE } });
    const root = named(spans, "root");
    const step = named(spans, "step");

    expect(root.spanContext().traceId).toBe(TRACE);
    expect(root.parentSpanContext?.spanId).toBe(SPAN);
    expect(root.spanContext().traceState?.serialize()).toBe(STATE);
    expect(step.spanContext().traceId).toBe(TRACE);
    expect(step.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(root.kind).toBe(SpanKind.INTERNAL);
  });

  it("an external caller: a fresh trace id and an external-caller link, only on the root span", async () => {
    const spans = await exported({ links: [{ traceparent: PARENT, kind: "external-caller" }] });
    const root = named(spans, "root");
    const step = named(spans, "step");

    expect(root.spanContext().traceId).not.toBe(TRACE);
    expect(root.parentSpanContext).toBeUndefined();
    expect(root.links).toHaveLength(1);
    expect(root.links[0]?.context.traceId).toBe(TRACE);
    expect(root.links[0]?.context.spanId).toBe(SPAN);
    expect(root.links[0]?.attributes?.["agboss.link.kind"]).toBe("external-caller");
    expect(step.links).toHaveLength(0);
  });

  it("a queued child: parent and link at once, the link's attributes as given", async () => {
    const origin = queuedChildOriginOf(
      { traceparent: PARENT },
      { placement: ChildPlacement.AnyWorker, queuedAt: new Date(0) },
      new Date(250),
      false,
    );
    const root = named(await exported(origin), "root");

    expect(root.spanContext().traceId).toBe(TRACE);
    expect(root.links[0]?.attributes).toMatchObject({
      "agboss.link.kind": "queued-child",
      "agboss.queue.placement": "any-worker",
      "agboss.queue.wait_ms": 250,
    });
  });

  it("a link to a malformed traceparent is left out, the span still starts", async () => {
    const spans = await exported({ links: [{ traceparent: "garbage", kind: "external-caller" }] });

    expect(named(spans, "root").links).toHaveLength(0);
  });
});
