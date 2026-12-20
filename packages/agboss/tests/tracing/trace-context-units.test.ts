/**
 * #1611: the pure pieces the trace of a pass stands on, each held to its exact output: the W3C readers
 * and derivations, a link added to an origin, a takeover's and a queued child's link, the trace a pass
 * runs in, and a step's frame trace out of the emitter's live span.
 */
import { describe, expect, it, vi } from "vitest";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import type { RemoteChildRun } from "../../src/flow/runtime/remote/remote-child-run.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import type { InboundMesh } from "../../src/mesh/inbound-mesh.js";
import { traceOriginOfInbound } from "../../src/mesh/inbound-trace.js";
import { frameTraceOf, liveFrameTraceOf, passTraceOf } from "../../src/tracing/frame-trace-of.js";
import {
  claimedPassTraceOf,
  emitterOf,
  queuedChildOriginOf,
} from "../../src/tracing/queued-child-link.js";
import { takeoverLinkOf } from "../../src/tracing/takeover-link.js";
import { withLink, type AgbossSpanLink } from "../../src/tracing/trace-origin.js";
import {
  hexOf,
  isSampled,
  sanitizeTracestate,
  spanIdOfStep,
  traceContextOf,
  traceIdOfRoot,
  parseTraceparent,
} from "../../src/tracing/w3c-trace-context.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
const VALID = `00-${TRACE}-${SPAN}-01`;
const OTHER = `00-${"a".repeat(32)}-${"b".repeat(16)}-00`;

describe("W3C trace context: the exact readers", () => {
  it("refuses a traceparent that something precedes", () => {
    expect(parseTraceparent(`x${VALID}`)).toBeUndefined();
  });

  it("trims a member's whitespace at both ends only: every leading and trailing blank, none inside", () => {
    expect(sanitizeTracestate("  \t a=1  ,b=2 \t ")).toBe("a=1,b=2");
    expect(sanitizeTracestate("a=x y")).toBe("a=x y");
    expect(sanitizeTracestate("a=1\t ,b=x  y")).toBe("a=1,b=x  y");
  });

  it("drops a key that starts or ends with a character the grammar refuses", () => {
    expect(sanitizeTracestate("Ab=1,-a=1,_a=1,a!b=1,ok=1")).toBe("ok=1");
  });

  it("keeps a key of 256 characters and drops one of 257", () => {
    const key256 = "k".repeat(256);
    expect(sanitizeTracestate(`${key256}=1`)).toBe(`${key256}=1`);
    expect(sanitizeTracestate(`${key256}k=1`)).toBeUndefined();
  });

  it("keeps members totalling exactly 512 characters with their commas, and no more", () => {
    const member = (name: string): string => `${name}=${"v".repeat(168)}`; // 170 characters
    const exact = [member("a"), member("b"), member("c")].join(","); // 170 * 3 + 2 = 512
    expect(exact).toHaveLength(512);
    expect(sanitizeTracestate(exact)).toBe(exact);
    const over = `${exact},d=1`;
    expect(sanitizeTracestate(over)).toBe(exact);
  });

  it("derives ids from the SHA-256 of the text: the same text, the same id, cut to the length", () => {
    expect(hexOf("a", 7)).toBe("ca97811");
    expect(traceIdOfRoot("root-1")).toBe("d0b6b951d313294318002dfa2c33f529");
    expect(spanIdOfStep("key-1")).toBe("be2974546978e373");
    expect(spanIdOfStep("key-1", "inner")).toBe("10b9975b25eff264");
  });

  it("reads the sampled bit of the flags", () => {
    expect(isSampled(1)).toBe(true);
    expect(isSampled(3)).toBe(true);
    expect(isSampled(0)).toBe(false);
    expect(isSampled(2)).toBe(false);
  });

  it("gives a trace context with no tracestate key when none is left, and the sanitized one otherwise", () => {
    expect(traceContextOf({ traceparent: VALID })).toStrictEqual({ traceparent: VALID });
    expect(traceContextOf({ traceparent: VALID, tracestate: "bad" })).toStrictEqual({
      traceparent: VALID,
    });
    expect(traceContextOf({ traceparent: VALID, tracestate: "a=1" })).toStrictEqual({
      traceparent: VALID,
      tracestate: "a=1",
    });
  });
});

describe("withLink", () => {
  const link: AgbossSpanLink = { traceparent: VALID, kind: "pause-resume" };
  const second: AgbossSpanLink = { traceparent: OTHER, kind: "queued-child" };

  it("is the origin itself when there is no link", () => {
    const origin = { links: [second] };
    expect(withLink(origin, undefined)).toBe(origin);
    expect(withLink(undefined, undefined)).toBeUndefined();
  });

  it("makes an origin of the link alone when there is none", () => {
    expect(withLink(undefined, link)).toStrictEqual({ links: [link] });
  });

  it("appends to the links and keeps the rest of the origin", () => {
    const parent = { traceparent: OTHER };
    expect(withLink({ parent, isNextTurn: true, links: [second] }, link)).toStrictEqual({
      parent,
      isNextTurn: true,
      links: [second, link],
    });
    expect(withLink({ parent }, link)).toStrictEqual({ parent, links: [link] });
  });
});

describe("takeoverLinkOf", () => {
  it("gives none for a checkpoint with no valid traceparent", () => {
    expect(takeoverLinkOf(undefined)).toBeUndefined();
    expect(takeoverLinkOf("garbage", { reason: "crash" })).toBeUndefined();
  });

  it("links to the trimmed span with no attributes key when no fact is given", () => {
    expect(takeoverLinkOf(` ${VALID} `)).toStrictEqual({
      traceparent: VALID,
      kind: "lease-takeover",
    });
    expect(takeoverLinkOf(VALID, undefined)).toStrictEqual({
      traceparent: VALID,
      kind: "lease-takeover",
    });
  });

  it("carries the reason alone, or each token as it is, zero included", () => {
    expect(takeoverLinkOf(VALID, { reason: "stop" })?.attributes).toStrictEqual({
      "agboss.lease.reason": "stop",
    });
    expect(takeoverLinkOf(VALID, { reason: "crash", token: 0 })?.attributes).toStrictEqual({
      "agboss.lease.reason": "crash",
      "agboss.lease.token": 0,
    });
    expect(takeoverLinkOf(VALID, { reason: "crash", previousToken: 4 })?.attributes).toStrictEqual({
      "agboss.lease.reason": "crash",
      "agboss.lease.previous_token": 4,
    });
    expect(
      takeoverLinkOf(VALID, { reason: "lost", token: 5, previousToken: 4 })?.attributes,
    ).toStrictEqual({
      "agboss.lease.reason": "lost",
      "agboss.lease.token": 5,
      "agboss.lease.previous_token": 4,
    });
  });
});

describe("queuedChildOriginOf", () => {
  const queuedAt = new Date("2026-12-01T10:00:00.000Z");
  const now = new Date("2026-12-01T10:00:02.500Z");
  const launch = { traceparent: VALID, tracestate: "a=1,bad" };

  it("gives none for a run with no (valid) launching span", () => {
    expect(queuedChildOriginOf(undefined, { queuedAt }, now, false)).toBeUndefined();
    expect(queuedChildOriginOf({}, { queuedAt }, now, false)).toBeUndefined();
    expect(
      queuedChildOriginOf({ traceparent: "garbage" }, { queuedAt }, now, true),
    ).toBeUndefined();
  });

  it("continues the launching span and links to it with the queue's placement and wait", () => {
    expect(
      queuedChildOriginOf(launch, { queuedAt, placement: ChildPlacement.OtherWorker }, now, false),
    ).toStrictEqual({
      parent: { traceparent: VALID, tracestate: "a=1" },
      links: [
        {
          traceparent: VALID,
          tracestate: "a=1",
          kind: "queued-child",
          attributes: { "agboss.queue.placement": "other-worker", "agboss.queue.wait_ms": 2500 },
        },
      ],
    });
  });

  it("names no placement when it has none, and never a negative wait", () => {
    const origin = queuedChildOriginOf({ traceparent: VALID }, { queuedAt: now }, queuedAt, false);
    expect(origin?.links?.[0]?.attributes).toStrictEqual({ "agboss.queue.wait_ms": 0 });
  });

  it("follows the pause rule once resumed: the parent, and only the valid pause links", () => {
    const pause: AgbossSpanLink = { traceparent: OTHER, kind: "pause-resume" };
    const bad: AgbossSpanLink = { traceparent: "garbage", kind: "pause-resume" };
    expect(queuedChildOriginOf(launch, { queuedAt }, now, true, [bad, pause])).toStrictEqual({
      parent: { traceparent: VALID, tracestate: "a=1" },
      links: [pause],
    });
  });

  it("has no links key when a resumed child has no valid pause link", () => {
    const bad: AgbossSpanLink = { traceparent: "garbage", kind: "pause-resume" };
    expect(queuedChildOriginOf(launch, { queuedAt }, now, true)).toStrictEqual({
      parent: { traceparent: VALID, tracestate: "a=1" },
    });
    expect(queuedChildOriginOf(launch, { queuedAt }, now, true, [bad])).toStrictEqual({
      parent: { traceparent: VALID, tracestate: "a=1" },
    });
  });
});

describe("emitterOf", () => {
  it("gives the application's emitter, or nothing without one", () => {
    const emitter = { marker: "emitter" };
    expect(emitterOf({})).toStrictEqual({});
    expect(emitterOf({ tracing: {} as never })).toStrictEqual({});
    expect(emitterOf({ tracing: { emitter } as never })).toStrictEqual({ tracing: emitter });
  });
});

describe("claimedPassTraceOf", () => {
  const queuedAt = new Date("2026-12-01T10:00:00.000Z");
  const row = { queuedAt, placement: ChildPlacement.AnyWorker } as QueuedChildExecution;
  const clock = new VirtualClock(new Date("2026-12-01T10:00:07.000Z"));
  const run = (extra: Partial<RemoteChildRun>): Parameters<typeof claimedPassTraceOf>[0] => ({
    initial: { child: { rootExecutionId: "root-1" } },
    traceContext: { traceparent: VALID },
    ...extra,
  });

  it("runs in the launching step's trace, with the wait read on the worker's clock", () => {
    const pass = claimedPassTraceOf(run({}), row, clock);
    expect(pass.traceId).toBe(TRACE);
    expect(pass.origin?.links).toStrictEqual([
      {
        traceparent: VALID,
        tracestate: undefined,
        kind: "queued-child",
        attributes: { "agboss.queue.placement": "any-worker", "agboss.queue.wait_ms": 7000 },
      },
    ]);
  });

  it("reads the wait on the system clock when the worker gives none", () => {
    // the system clock is read through the (frozen) system time, so the wait is exact
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-01T10:01:00.000Z"));
      const wait = claimedPassTraceOf(run({}), row, undefined).origin?.links?.[0]?.attributes?.[
        "agboss.queue.wait_ms"
      ];
      expect(wait).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows its pauses, not the queue, when it is a resumed child", () => {
    const pause: AgbossSpanLink = { traceparent: OTHER, kind: "pause-resume" };
    const pass = claimedPassTraceOf(
      run({ resume: { p: "answer" }, pauseLinks: [pause] }),
      row,
      clock,
    );
    expect(pass.origin?.links).toStrictEqual([pause]);
  });

  it("starts in its tree's trace when it has no launching span", () => {
    const pass = claimedPassTraceOf(run({ traceContext: undefined }), row, clock);
    expect(pass).toStrictEqual({
      traceId: traceIdOfRoot("root-1"),
      traceFlags: 1,
      origin: undefined,
    });
  });
});

describe("passTraceOf", () => {
  it("derives the trace from the tree's root when no parent gives one", () => {
    expect(passTraceOf("root-1", undefined)).toStrictEqual({
      traceId: "d0b6b951d313294318002dfa2c33f529",
      traceFlags: 1,
      origin: undefined,
    });
    const links = [{ traceparent: VALID, kind: "pause-resume" as const }];
    expect(passTraceOf("root-1", { links }).origin).toStrictEqual({ links });
    expect(passTraceOf("root-1", { parent: { traceparent: "garbage" } }).traceId).toBe(
      traceIdOfRoot("root-1"),
    );
  });

  it("continues a valid parent's trace with its flags and its sanitized tracestate", () => {
    const origin = { parent: { traceparent: OTHER, tracestate: "a=1,bad" } };
    expect(passTraceOf("root-1", origin)).toStrictEqual({
      traceId: "a".repeat(32),
      traceFlags: 0,
      tracestate: "a=1",
      origin,
    });
  });
});

describe("a step's frame trace", () => {
  const context = { traceId: TRACE, spanId: SPAN, traceFlags: 1 };
  const sourceOf = (
    spanContextOf: (runId: string | undefined) => unknown,
  ): { name: string; spanContextOf: typeof spanContextOf } => ({
    name: "agboss-otel",
    spanContextOf,
  });

  it("reads no span out of callbacks that are none, or hold no handler of the emitter", () => {
    expect(liveFrameTraceOf(undefined)).toBeUndefined();
    expect(liveFrameTraceOf({})).toBeUndefined();
    expect(liveFrameTraceOf({ callbacks: null as never })).toBeUndefined();
    expect(liveFrameTraceOf({ callbacks: "text" as never })).toBeUndefined();
    expect(liveFrameTraceOf({ callbacks: {} as never })).toBeUndefined();
    expect(liveFrameTraceOf({ callbacks: { handlers: "none" } as never })).toBeUndefined();
  });

  it("passes over every handler that is not the emitter's, without calling it", () => {
    const calls: string[] = [];
    const impostor = {
      name: "someone-else",
      spanContextOf: () => {
        calls.push("impostor");
        return context;
      },
    };
    const handlers = [
      null,
      "text",
      42,
      impostor,
      { name: "agboss-otel" },
      { name: "agboss-otel", spanContextOf: "not a function" },
      sourceOf(() => undefined),
      sourceOf(() => context),
    ];
    expect(liveFrameTraceOf({ callbacks: handlers as never })).toStrictEqual(context);
    expect(calls).toStrictEqual([]);
  });

  it("asks for the span of the run the callback manager belongs to; an array has none", () => {
    const asked: unknown[] = [];
    const handler = sourceOf((runId) => {
      asked.push(runId);
      return context;
    });
    liveFrameTraceOf({ callbacks: [handler] as never });
    liveFrameTraceOf({
      callbacks: { handlers: [handler], getParentRunId: () => "run-7" } as never,
    });
    liveFrameTraceOf({ callbacks: { handlers: [handler] } as never });
    expect(asked).toStrictEqual([undefined, "run-7", undefined]);
  });

  it("carries the span's sanitized tracestate, or none", () => {
    const withState = sourceOf(() => ({
      ...context,
      traceState: { serialize: () => "a=1,bad" },
    }));
    expect(liveFrameTraceOf({ callbacks: [withState] as never })).toStrictEqual({
      ...context,
      tracestate: "a=1",
    });
    const empty = sourceOf(() => ({ ...context, traceState: { serialize: () => "bad" } }));
    expect(liveFrameTraceOf({ callbacks: [empty] as never })).toStrictEqual(context);
  });

  it("falls back to its pass's trace with the step's own span id, or gives none without a pass", () => {
    expect(frameTraceOf(undefined, undefined, "key-1")).toBeUndefined();
    const pass = passTraceOf("root-1", { parent: { traceparent: OTHER, tracestate: "a=1" } });
    expect(frameTraceOf(undefined, pass, "key-1")).toStrictEqual({
      traceId: "a".repeat(32),
      spanId: "be2974546978e373",
      traceFlags: 0,
      tracestate: "a=1",
    });
    expect(frameTraceOf(undefined, passTraceOf("root-1", undefined), "key-1")).toStrictEqual({
      traceId: "d0b6b951d313294318002dfa2c33f529",
      spanId: "be2974546978e373",
      traceFlags: 1,
    });
  });

  it("prefers the live span over its pass", () => {
    const pass = passTraceOf("root-1", undefined);
    expect(
      frameTraceOf({ callbacks: [sourceOf(() => context)] as never }, pass, "key-1"),
    ).toStrictEqual(context);
  });
});

describe("traceOriginOfInbound", () => {
  const mesh = (extra: Partial<InboundMesh>): InboundMesh => ({ chain: [], ...extra });

  it("is the explicit origin when the request is no inbound mesh call", () => {
    const explicit = { parent: { traceparent: VALID } };
    expect(traceOriginOfInbound(undefined, explicit)).toBe(explicit);
    expect(traceOriginOfInbound(undefined, undefined)).toBeUndefined();
  });

  it("starts a trace of its own when the call brings no span at all", () => {
    expect(traceOriginOfInbound(mesh({}), undefined)).toBeUndefined();
    expect(traceOriginOfInbound(mesh({}), {})).toBeUndefined();
  });

  it("continues a trusted caller's span, tracestate and all, with no links key", () => {
    expect(
      traceOriginOfInbound(mesh({ traceparent: VALID, tracestate: "a=1" }), undefined),
    ).toStrictEqual({ parent: { traceparent: VALID, tracestate: "a=1" } });
  });

  it("only links to an external caller's span, with no parent key", () => {
    expect(traceOriginOfInbound(mesh({ externalCaller: OTHER }), undefined)).toStrictEqual({
      links: [{ traceparent: OTHER, kind: "external-caller" }],
    });
  });

  it("lets the explicit parent win and keeps its links before the external caller's", () => {
    const explicitLink: AgbossSpanLink = { traceparent: VALID, kind: "pause-resume" };
    const explicit = { parent: { traceparent: OTHER }, links: [explicitLink] };
    expect(
      traceOriginOfInbound(mesh({ traceparent: VALID, externalCaller: VALID }), explicit),
    ).toStrictEqual({
      parent: { traceparent: OTHER },
      links: [explicitLink, { traceparent: VALID, kind: "external-caller" }],
    });
  });
});
