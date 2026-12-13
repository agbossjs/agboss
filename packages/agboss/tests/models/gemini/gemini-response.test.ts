/** #1518: what a Gemini answer says — its text and calls, how it finished, and the field that is wrong when it is none. */
import { describe, expect, it } from "vitest";
import { FinishReason } from "../../../src/models/finish-reason.js";
import {
  deltaOf,
  finishOf,
  finishReasonOf,
  GeminiFinishError,
  GeminiResponseError,
  responseOf,
  type CallNumbering,
} from "../../../src/models/gemini/gemini-response.js";

const numbering = (): CallNumbering => ({ responseId: undefined, next: 0 });
const bodyOf = (parts: unknown[]) => responseOf({ candidates: [{ content: { parts } }] });

describe("#1518: an answer that is none names the field, never the body", () => {
  it.each([
    ["a body that is no object", 5, "body"],
    ["a list", [], "body"],
    ["candidates that are no list", { candidates: "x" }, "candidates"],
    ["a candidate that is no object", { candidates: [3] }, "candidates.0"],
    [
      "a finishReason that is no text",
      { candidates: [{ finishReason: 3 }] },
      "candidates.0.finishReason",
    ],
    ["a content that is no object", { candidates: [{ content: 3 }] }, "candidates.0.content"],
    [
      "parts that are no list",
      { candidates: [{ content: { parts: 3 } }] },
      "candidates.0.content.parts",
    ],
    [
      "a text that is no text",
      { candidates: [{ content: { parts: [{ text: 3 }] } }] },
      "candidates.0.content.parts.0.text",
    ],
    [
      "a thought that is no flag",
      { candidates: [{ content: { parts: [{ thought: "yes" }] } }] },
      "candidates.0.content.parts.0.thought",
    ],
    [
      "a signature that is no text",
      { candidates: [{ content: { parts: [{ thoughtSignature: 1 }] } }] },
      "candidates.0.content.parts.0.thoughtSignature",
    ],
    [
      "a function call with no name",
      { candidates: [{ content: { parts: [{ functionCall: {} }] } }] },
      "candidates.0.content.parts.0.functionCall.name",
    ],
    [
      "function call args that are no object",
      { candidates: [{ content: { parts: [{ functionCall: { name: "f", args: 3 } }] } }] },
      "candidates.0.content.parts.0.functionCall.args",
    ],
    [
      "a function call id that is no text",
      { candidates: [{ content: { parts: [{ functionCall: { name: "f", id: 3 } }] } }] },
      "candidates.0.content.parts.0.functionCall.id",
    ],
    ["a usage that is no object", { usageMetadata: 3 }, "usageMetadata"],
    [
      "a negative count",
      { usageMetadata: { promptTokenCount: -1 } },
      "usageMetadata.promptTokenCount",
    ],
    [
      "a count that is no whole number",
      { usageMetadata: { candidatesTokenCount: 1.5 } },
      "usageMetadata.candidatesTokenCount",
    ],
    [
      "a thoughts count that is no number",
      { usageMetadata: { thoughtsTokenCount: "1" } },
      "usageMetadata.thoughtsTokenCount",
    ],
    [
      "a cached count that is no number",
      { usageMetadata: { cachedContentTokenCount: "1" } },
      "usageMetadata.cachedContentTokenCount",
    ],
    [
      "a total that is no number",
      { usageMetadata: { totalTokenCount: "1" } },
      "usageMetadata.totalTokenCount",
    ],
    ["a modelVersion that is no text", { modelVersion: 1 }, "modelVersion"],
    ["a responseId that is no text", { responseId: 1 }, "responseId"],
    ["a promptFeedback that is no object", { promptFeedback: 1 }, "promptFeedback"],
    [
      "a blockReason that is no text",
      { promptFeedback: { blockReason: 1 } },
      "promptFeedback.blockReason",
    ],
  ])("%s", (_name, body, field) => {
    const error = (() => {
      try {
        responseOf(body);
      } catch (thrown) {
        return thrown as Error;
      }
      return undefined;
    })();

    expect(error).toBeInstanceOf(GeminiResponseError);
    expect(error?.name).toBe("GeminiResponseError");
    expect(error?.message).toBe(
      `Gemini API: the answer is not a generateContent response (${field})`,
    );
  });

  it("every field that is wrong is named, in order", () => {
    expect(() => responseOf({ modelVersion: 1, usageMetadata: { promptTokenCount: -1 } })).toThrow(
      "(usageMetadata.promptTokenCount, modelVersion)",
    );
  });

  it("a response is read with the fields it does not know passing", () => {
    expect(responseOf({ candidates: [], other: { x: 1 } })).toMatchObject({ other: { x: 1 } });
    expect(responseOf({})).toEqual({});
  });
});

describe("#1518: the delta of an answer", () => {
  it("its spoken text is joined with nothing between, its thinking left out", () => {
    const delta = deltaOf(
      bodyOf([{ text: "a" }, { text: "hmm", thought: true }, { text: "b" }, { thought: true }, {}]),
      numbering(),
      "gemini-2.5-flash",
    );

    expect(delta).toEqual({ text: "ab", calls: [] });
  });

  it("a thought flagged false is spoken", () => {
    expect(deltaOf(bodyOf([{ text: "x", thought: false }]), numbering(), "m").text).toBe("x");
  });

  it.each([
    ["no candidates", {}],
    ["no content", { candidates: [{}] }],
    ["no parts", { candidates: [{ content: {} }] }],
    ["no first candidate", { candidates: [] }],
    ["parts that are empty", { candidates: [{ content: { parts: [] } }] }],
  ])("%s say nothing", (_name, body) => {
    expect(deltaOf(responseOf(body), numbering(), "m")).toEqual({ text: "", calls: [] });
  });

  it("only the first candidate is read", () => {
    const body = responseOf({
      candidates: [
        { content: { parts: [{ text: "first" }] } },
        { content: { parts: [{ text: "second" }] } },
      ],
    });

    expect(deltaOf(body, numbering(), "m").text).toBe("first");
  });

  it("its calls are numbered after the response id, one by one, across the events of a stream", () => {
    const state: CallNumbering = { responseId: "resp-9", next: 0 };
    const call = (name: string) => ({ functionCall: { name, args: { a: 1 } } });

    const first = deltaOf(bodyOf([call("f"), { text: "t" }, call("g")]), state, "m");
    const second = deltaOf(bodyOf([call("h")]), state, "m");

    expect(first.calls).toEqual([
      { name: "f", args: { a: 1 }, id: "resp-9-0", type: "tool_call" },
      { name: "g", args: { a: 1 }, id: "resp-9-1", type: "tool_call" },
    ]);
    expect(second.calls.map((c) => c.id)).toEqual(["resp-9-2"]);
    expect(state.next).toBe(3);
  });

  it("a call with no response id is numbered 'gemini'; one with an id of its own keeps it, and still takes its number", () => {
    const state = numbering();

    const delta = deltaOf(
      bodyOf([
        { functionCall: { name: "f" } },
        { functionCall: { name: "g", id: "own" } },
        { functionCall: { name: "h" } },
      ]),
      state,
      "m",
    );

    expect(delta.calls).toEqual([
      { name: "f", args: {}, id: "gemini-0", type: "tool_call" },
      { name: "g", args: {}, id: "own", type: "tool_call" },
      { name: "h", args: {}, id: "gemini-2", type: "tool_call" },
    ]);
  });

  it("a call carries the signature of its part, for the model that signed it", () => {
    const delta = deltaOf(
      bodyOf([
        { functionCall: { name: "f" }, thoughtSignature: "SIG" },
        { functionCall: { name: "g" } },
      ]),
      numbering(),
      "models/gemini-3-pro",
    );

    expect(delta.calls[0]).toMatchObject({
      gemini: { thoughtSignature: "SIG", model: "gemini-3-pro" },
    });
    expect(delta.calls[1]).not.toHaveProperty("gemini");
  });
});

describe("#1518: how an answer finished", () => {
  it.each([
    ["STOP", false, FinishReason.Stop],
    ["STOP", true, FinishReason.ToolCalls],
    ["MAX_TOKENS", false, FinishReason.Length],
    ["MAX_TOKENS", true, FinishReason.Length],
    ["SAFETY", false, FinishReason.ContentFilter],
    ["RECITATION", false, FinishReason.ContentFilter],
    ["BLOCKLIST", false, FinishReason.ContentFilter],
    ["PROHIBITED_CONTENT", false, FinishReason.ContentFilter],
    ["SPII", false, FinishReason.ContentFilter],
    ["LANGUAGE", false, FinishReason.ContentFilter],
    ["IMAGE_SAFETY", false, FinishReason.ContentFilter],
    ["IMAGE_PROHIBITED_CONTENT", false, FinishReason.ContentFilter],
    ["IMAGE_RECITATION", false, FinishReason.ContentFilter],
  ])("finishReason %s (calls: %s) is %s", (reason, hasCalls, expected) => {
    expect(finishOf(reason, undefined, hasCalls)).toEqual({ kind: "finished", reason: expected });
  });

  it("a prompt the model refused is a content filter, whatever the reason says", () => {
    expect(finishOf("STOP", "SAFETY", true)).toEqual({
      kind: "finished",
      reason: FinishReason.ContentFilter,
    });
    expect(finishOf(undefined, "OTHER", false)).toEqual({
      kind: "finished",
      reason: FinishReason.ContentFilter,
    });
  });

  it("an empty block reason is no block", () => {
    expect(finishOf("STOP", "", false)).toEqual({ kind: "finished", reason: FinishReason.Stop });
    expect(finishOf(undefined, "", false)).toEqual({ kind: "failed", name: "missing" });
  });

  it.each([
    [undefined, "missing"],
    ["", "missing"],
    ["OTHER", "OTHER"],
    ["MALFORMED_FUNCTION_CALL", "MALFORMED_FUNCTION_CALL"],
    ["something new", "something new"],
  ])("finishReason %j is no answer: it fails as %s", (reason, name) => {
    expect(finishOf(reason, undefined, true)).toEqual({ kind: "failed", name });
  });

  it("the finishReason of the first candidate; an unspecified or empty one is none", () => {
    const at = (candidate: unknown) => finishReasonOf(responseOf({ candidates: [candidate] }));

    expect(at({ finishReason: "STOP" })).toBe("STOP");
    expect(at({ finishReason: "OTHER" })).toBe("OTHER");
    expect(at({ finishReason: "" })).toBeUndefined();
    expect(at({ finishReason: "FINISH_REASON_UNSPECIFIED" })).toBeUndefined();
    expect(at({})).toBeUndefined();
    expect(finishReasonOf(responseOf({ candidates: [] }))).toBeUndefined();
    expect(finishReasonOf(responseOf({}))).toBeUndefined();
  });

  it("an answer that ended as none names the reason, never the text", () => {
    const error = new GeminiFinishError("OTHER");

    expect(error.name).toBe("GeminiFinishError");
    expect(error.finishReason).toBe("OTHER");
    expect(error.message).toBe("Gemini API: the answer ended with finishReason OTHER");
  });
});
