/**
 * #1518: what a Gemini stream's events say to the guard that reads every streamed answer — a candidate's
 * `finishReason` ends it (there is no `[DONE]`), and an `{ error }` is the call's failure as Google's status
 * names it — and that the OpenAI dialect is read as it was.
 */
import { describe, expect, it } from "vitest";
import { EventScanner, failureOfErrorObject } from "../../../src/models/calls/event-stream.js";
import { geminiFailureOf, geminiSignalsOf } from "../../../src/models/gemini/gemini-signals.js";
import { ModelFailure } from "../../../src/models/model-failure.js";

const encoder = new TextEncoder();
const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
const signalsOf = (...events: unknown[]) => {
  const scanner = new EventScanner();
  return events.flatMap((event) => scanner.push(encoder.encode(frame(event))));
};
const text = (value: string, extra: Record<string, unknown> = {}) => ({
  candidates: [{ content: { role: "model", parts: [{ text: value }] }, ...extra }],
});

describe("#1518: a Gemini stream is complete when a candidate says why it ended", () => {
  it("text, thinking and a function call are content", () => {
    expect(signalsOf(text("hi"))).toEqual([{ kind: "content" }]);
    expect(
      signalsOf({ candidates: [{ content: { parts: [{ text: "hmm", thought: true }] } }] }),
    ).toEqual([{ kind: "content" }]);
    expect(
      signalsOf({
        candidates: [{ content: { parts: [{ functionCall: { name: "f", args: {} } }] } }],
      }),
    ).toEqual([{ kind: "content" }]);
  });

  it("a finishReason ends the answer: with its last text, content then the end; alone, the end", () => {
    expect(signalsOf(text("bye", { finishReason: "STOP" }))).toEqual([
      { kind: "content" },
      { kind: "end" },
    ]);
    expect(signalsOf({ candidates: [{ finishReason: "MAX_TOKENS" }] })).toEqual([{ kind: "end" }]);
    expect(
      signalsOf({ candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }] }),
    ).toEqual([{ kind: "end" }]);
  });

  it("an event that only counts tokens, an empty text, or no reason yet says nothing", () => {
    expect(signalsOf({ usageMetadata: { totalTokenCount: 4 } })).toEqual([]);
    expect(signalsOf(text(""))).toEqual([]);
    expect(signalsOf(text("x", { finishReason: "FINISH_REASON_UNSPECIFIED" }))).toEqual([
      { kind: "content" },
    ]);
    expect(signalsOf({ candidates: [{ finishReason: "" }] })).toEqual([]);
    expect(
      signalsOf({ candidates: [{ content: { parts: [5, null, { thoughtSignature: "s" }] } }] }),
    ).toEqual([]);
    expect(signalsOf({ candidates: ["x"], promptFeedback: 1 })).toEqual([]);
  });

  it("a prompt the model refused ends the answer: no candidate will follow", () => {
    expect(signalsOf({ promptFeedback: { blockReason: "SAFETY" } })).toEqual([{ kind: "end" }]);
    expect(signalsOf({ promptFeedback: { blockReason: "" } })).toEqual([]);
    expect(signalsOf({ promptFeedback: {} })).toEqual([]);
  });

  it("an OpenAI event is read as before: no candidates, no Gemini", () => {
    expect(signalsOf({ choices: [{ delta: { content: "a" }, finish_reason: "stop" }] })).toEqual([
      { kind: "content" },
      { kind: "end" },
    ]);
    expect(signalsOf({ id: "x" })).toEqual([]);
  });

  it.each([
    ["RESOURCE_EXHAUSTED", 429, ModelFailure.RateLimited],
    ["UNAVAILABLE", 503, ModelFailure.ServerError],
    ["INTERNAL", 500, ModelFailure.ServerError],
    ["UNKNOWN", 500, ModelFailure.ServerError],
    ["DEADLINE_EXCEEDED", 504, ModelFailure.Timeout],
    ["INVALID_ARGUMENT", 400, undefined],
    ["UNAUTHENTICATED", 401, undefined],
    ["PERMISSION_DENIED", 403, undefined],
    ["NOT_FOUND", 404, undefined],
    ["FAILED_PRECONDITION", 400, undefined],
    ["OUT_OF_RANGE", 400, undefined],
    ["ALREADY_EXISTS", 409, undefined],
    ["CANCELLED", 499, undefined],
  ])("an error event %s is %s's failure: %s", (status, code, failure) => {
    const [signal] = signalsOf({ error: { code, status, message: "m" } });

    expect(signal).toEqual({ kind: "error", message: "m", failure });
    // the status word decides, whatever the code says
    expect(failureOfErrorObject({ status, code: 200 })).toBe(failure);
  });

  it("an error that names no Google status is read by its code, as before", () => {
    expect(failureOfErrorObject({ code: 429 })).toBe(ModelFailure.RateLimited);
    expect(failureOfErrorObject({ status: "SOMETHING_NEW", code: 503 })).toBe(
      ModelFailure.ServerError,
    );
    expect(failureOfErrorObject({ status: "toString", code: 503 })).toBe(ModelFailure.ServerError);
    expect(failureOfErrorObject({ code: "rate_limit" })).toBe(ModelFailure.RateLimited);
  });
});

describe("#1518: Gemini's signals read directly", () => {
  it.each([
    "INVALID_ARGUMENT",
    "FAILED_PRECONDITION",
    "OUT_OF_RANGE",
    "UNAUTHENTICATED",
    "PERMISSION_DENIED",
    "NOT_FOUND",
    "ALREADY_EXISTS",
    "CANCELLED",
  ])("%s is a request's refusal whatever the code says: no failure of the provider", (status) => {
    expect(geminiFailureOf({ status, code: 503 })).toBeUndefined();
    expect(failureOfErrorObject({ status, code: 503 })).toBeUndefined();
  });

  it.each([
    ["no status", {}],
    ["a status that is no text", { status: 503 }],
    ["a status that is none known", { status: "SOMETHING_NEW" }],
    ["a status of an object's own property", { status: "toString" }],
  ])("%s is read by its code, as the other dialects do", (_name, error) => {
    expect(geminiFailureOf(error)).toBeNull();
    expect(failureOfErrorObject({ ...error, code: 503 })).toBe(ModelFailure.ServerError);
  });

  it("a candidate's parts that are no objects say nothing and are not read as objects", () => {
    expect(
      geminiSignalsOf({
        candidates: [{ content: { parts: [null, 5, "text", [], { text: "x" }] } }],
      }),
    ).toEqual([{ kind: "content" }]);
    expect(geminiSignalsOf({ candidates: [{ content: { parts: [null] } }] })).toEqual([]);
  });

  it("a candidate has content when any of its parts has, not only when all do", () => {
    expect(
      geminiSignalsOf({
        candidates: [{ content: { parts: [{ text: "x" }, { inlineData: { data: "A" } }] } }],
      }),
    ).toEqual([{ kind: "content" }]);
  });

  it("an event with usage only has no candidates to read", () => {
    expect(geminiSignalsOf({ usageMetadata: { totalTokenCount: 1 } })).toEqual([]);
    expect(geminiSignalsOf({ usageMetadata: { totalTokenCount: 1 }, candidates: "x" })).toEqual([]);
  });
});
