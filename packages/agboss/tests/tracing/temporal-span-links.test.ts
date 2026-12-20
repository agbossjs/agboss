/**
 * #1611 AC2 — a trace context that crosses a pause or a takeover survives it: the pausing step's
 * span is kept in the pause (a durable record), a resumed pass starts a trace of its own (the old one
 * may be days old) linked to it, a pass that takes an execution over links to the span the lost pass
 * got to; no `tracestate` is stored, and a record that is no traceparent is read as none.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { pauseKeyOf, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { pauseRecordOfJson } from "../../src/infrastructure/stored-pause.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { takeoverLinkOf } from "../../src/tracing/takeover-link.js";
import { pauseResumeLinkOf, resumeOriginOf } from "../../src/tracing/pause-links.js";
import { execute } from "../helpers/flow.js";
import {
  asked,
  ListingApplication,
  managerFlow,
  resetAsked,
} from "../flow/fixtures/list-pauses.fixture.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
const PAUSING = `00-${TRACE}-${SPAN}-01`;
const THREE_DAYS = 259_200_000;
const ASKED = new Date("2026-12-16T10:00:00.000Z");
const NOW = new Date(ASKED.getTime() + THREE_DAYS);

const pausedAt = (traceparent: string | undefined): PauseRecord => ({
  ...pauseOf("pause-a"),
  askedAt: ASKED,
  ...(traceparent === undefined ? {} : { traceparent }),
});

describe("AC2: a pause-resume link names the pausing step, the pause and how long it waited", () => {
  it("links the pausing span with the pause key and the wait on the application's clock", () => {
    const pause = pausedAt(PAUSING);

    expect(pauseResumeLinkOf(pause, NOW)).toEqual({
      traceparent: PAUSING,
      kind: "pause-resume",
      attributes: {
        "agboss.pause.key": pauseKeyOf(pause.tenantId, pause.pauseId),
        "agboss.pause.wait_ms": THREE_DAYS,
      },
    });
  });

  it("a wait is never negative", () => {
    expect(
      pauseResumeLinkOf(pausedAt(PAUSING), new Date(ASKED.getTime() - 1))?.attributes?.[
        "agboss.pause.wait_ms"
      ],
    ).toBe(0);
  });

  it("a pause opened before #1611, or with a broken traceparent, links nothing: N-1 rolling deploy", () => {
    expect(pauseResumeLinkOf(pausedAt(undefined), NOW)).toBeUndefined();
    expect(pauseResumeLinkOf(pausedAt("garbage"), NOW)).toBeUndefined();
  });
});

describe("AC2: a resumed pass never continues the pausing step's old trace", () => {
  const webhook = { traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`, tracestate: "v=1" };

  it("without a caller's trace context: no parent (a fresh trace), one link per pause", () => {
    const origin = resumeOriginOf([pausedAt(PAUSING), pausedAt(PAUSING)], NOW, undefined);

    expect(origin?.parent).toBeUndefined();
    expect(origin?.links?.map((link) => link.kind)).toEqual(["pause-resume", "pause-resume"]);
  });

  it("with the webhook's trace context: it is the parent, and the link stays", () => {
    const origin = resumeOriginOf([pausedAt(PAUSING)], NOW, { parent: webhook });

    expect(origin?.parent).toEqual(webhook);
    expect(origin?.links).toHaveLength(1);
  });

  it("no pause with a traceparent: the origin is the one given, as it is", () => {
    expect(resumeOriginOf([pausedAt(undefined)], NOW, undefined)).toBeUndefined();
    expect(resumeOriginOf([pausedAt(undefined)], NOW, { parent: webhook })).toEqual({
      parent: webhook,
    });
  });
});

describe("AC2: a follow-up of an A2A task links the previous turn's last span", () => {
  it("the pausing span is linked twice: as the pause answered and as the previous turn", () => {
    const origin = resumeOriginOf([pausedAt(PAUSING)], NOW, { isNextTurn: true });

    expect(origin?.links?.map((link) => link.kind)).toEqual(["pause-resume", "a2a-previous-turn"]);
    expect(new Set(origin?.links?.map((link) => link.traceparent))).toEqual(new Set([PAUSING]));
    expect(origin?.isNextTurn).toBe(true);
  });

  it("an ordinary resume carries no previous-turn link; a follow-up with nothing to link carries none", () => {
    expect(resumeOriginOf([pausedAt(PAUSING)], NOW, undefined)?.links?.map((l) => l.kind)).toEqual([
      "pause-resume",
    ]);
    expect(resumeOriginOf([pausedAt(undefined)], NOW, { isNextTurn: true })?.links).toBeUndefined();
  });
});

describe("AC2: the pause's traceparent is a durable record", () => {
  const roundTrip = (pause: PauseRecord): PauseRecord =>
    pauseRecordOfJson(JSON.parse(JSON.stringify(pause)));

  it("a store's JSON gives it back (the process that resumes may be another one)", () => {
    expect(roundTrip(pausedAt(PAUSING)).traceparent).toBe(PAUSING);
  });

  it("a stored value that is no traceparent is read as none: the pause is still readable, never an error", () => {
    for (const bad of ["garbage", `ff-${TRACE}-${SPAN}-01`, 5, null, {}]) {
      const json = { ...JSON.parse(JSON.stringify(pausedAt(undefined))), traceparent: bad };
      expect(pauseRecordOfJson(json).traceparent).toBeUndefined();
    }
  });
});

describe("AC2: a pass that takes an execution over links to the span the lost pass got to", () => {
  it("links the checkpoint's traceparent as lease-takeover", () => {
    expect(takeoverLinkOf(PAUSING)).toEqual({ traceparent: PAUSING, kind: "lease-takeover" });
  });

  it("a checkpoint written before #1611 (empty or absent), or with a broken value, links nothing", () => {
    for (const none of [undefined, "", "garbage", `00-${"0".repeat(32)}-${SPAN}-01`])
      expect(takeoverLinkOf(none)).toBeUndefined();
  });
});

describe("AC2: pause and resume, end to end, with a tracerProvider", () => {
  const manager = { actor: { id: "manager-1" } };

  async function pausedThenResumed(resumeWith: object = {}) {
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
      { threadId: "pt-1" },
    );
    expect(paused.status).toBe(ExecutionStatus.Paused);
    const firstPass = exporter.getFinishedSpans().map((span) => span.spanContext());
    const pauseId = asked.sent[0]?.pauseId ?? "";
    const done = await app.resume(
      { pauseId, decision: { approved: true } },
      { ...manager, ...resumeWith },
    );
    const spans = exporter.getFinishedSpans();
    await app.close();
    return { firstPass, done, spans, pauseId };
  }

  it("the resumed pass is a trace of its own with a pause-resume link to a span of the first pass", async () => {
    const { firstPass, done, spans } = await pausedThenResumed();

    expect(done.status).toBe(ExecutionStatus.Finished);
    const first = new Set(firstPass.map((context) => context.traceId));
    const resumed = spans.filter((span) => !first.has(span.spanContext().traceId));
    expect(first.size).toBe(1);
    expect(resumed.length).toBeGreaterThan(0);
    const linked = resumed
      .flatMap((span) => span.links)
      .find((link) => link.attributes?.["agboss.link.kind"] === "pause-resume");
    expect(linked).toBeDefined();
    expect(first.has(linked?.context.traceId ?? "")).toBe(true);
    expect(firstPass.map((context) => context.spanId)).toContain(linked?.context.spanId);
    expect(linked?.attributes?.["agboss.pause.wait_ms"]).toBeTypeOf("number");
    expect(String(linked?.attributes?.["agboss.pause.key"])).not.toBe("");
  });

  it("with ResumeOptions.traceContext: the resumed pass continues the webhook's trace, still linked", async () => {
    const webhook = { traceparent: `00-${"c".repeat(32)}-${"d".repeat(16)}-01` };
    const { spans } = await pausedThenResumed({ traceContext: webhook });

    const inWebhook = spans.filter((span) => span.spanContext().traceId === "c".repeat(32));
    expect(inWebhook.length).toBeGreaterThan(0);
    expect(inWebhook.some((span) => span.parentSpanContext?.spanId === "d".repeat(16))).toBe(true);
    expect(
      inWebhook
        .flatMap((span) => span.links)
        .some((link) => link.attributes?.["agboss.link.kind"] === "pause-resume"),
    ).toBe(true);
  });

  it("a malformed ResumeOptions.traceContext is ignored: a fresh trace, no error", async () => {
    const { done, spans } = await pausedThenResumed({ traceContext: { traceparent: "garbage" } });

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(spans.length).toBeGreaterThan(0);
  });
});
