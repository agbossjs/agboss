/**
 * #1518 AC3: audio, PDF and image parts reach Gemini as `inlineData`, a `thoughtSignature` survives the turns
 * of a tool loop and is left off a call another model made, and what the answer used — input, cached,
 * thinking and output — is what the ledger charges.
 */
import { AIMessage, HumanMessage, ToolMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { CostSource, recordUsage } from "../../../src/finops/usage.js";
import { contentOf } from "../../../src/models/content.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { FinishReason } from "../../../src/models/finish-reason.js";
import { GeminiFinishError } from "../../../src/models/gemini/gemini-response.js";
import { maskedMessageOf } from "../../../src/pii/message-mask.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { answer, gatewayOn, json, present, scripted, settingsOf, sse } from "./gemini.fixture.js";

const TOOL = {
  type: "function",
  function: { name: "lookup", description: "d", parameters: { type: "object", properties: {} } },
} as const;

const modelOn = (send: typeof fetch, extra = {}) =>
  gatewayOn(send).chatModel({
    user: { kind: "agent", agent: "scout" },
    settings: settingsOf("studio-provider", extra),
  });

describe("#1518 AC3: preserves thoughtSignature & bills audio/PDF/thought tokens", () => {
  it("an image, a PDF and an audio file go as inlineData after the text, in order", async () => {
    const stub = scripted([json(answer([{ text: "seen" }]))]);
    const content = contentOf("what is in these?", [
      { kind: "image", mediaType: "image/png", data: "AAAA" },
      { kind: "file", mediaType: "application/pdf", data: "BBBB" },
      { kind: "audio", mediaType: "audio/mpeg", data: "CCCC" },
      { kind: "video", mediaType: "video/mp4", data: "DDDD" },
    ]);

    await modelOn(stub.fetch).invoke([new HumanMessage({ content })]);

    expect(stub.seen[0]?.body?.contents).toEqual([
      {
        role: "user",
        parts: [
          { text: "what is in these?" },
          { inlineData: { mimeType: "image/png", data: "AAAA" } },
          { inlineData: { mimeType: "application/pdf", data: "BBBB" } },
          { inlineData: { mimeType: "audio/mpeg", data: "CCCC" } },
          { inlineData: { mimeType: "video/mp4", data: "DDDD" } },
        ],
      },
    ]);
  });

  it.each([
    ["image", { kind: "image", mediaType: "image/bmp", data: "A" }],
    ["audio", { kind: "audio", mediaType: "audio/amr", data: "A" }],
    ["video", { kind: "video", mediaType: "audio/x", data: "A" }],
    ["file", { kind: "file", mediaType: "text/plain", data: "A" }],
  ] as const)(
    "a %s Gemini does not read is model.unsupported-input, sent nowhere",
    async (_kind, part) => {
      const stub = scripted([json(answer([{ text: "x" }]))]);

      const error = await modelOn(stub.fetch as never)
        .invoke([new HumanMessage({ content: contentOf("see", [part]) })])
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ModelCallError);
      expect((error as ModelCallError).code).toBe("model.unsupported-input");
      expect((error as ModelCallError).mediaType).toBe(part.mediaType);
      expect(stub.seen).toHaveLength(0);
    },
  );

  it("the thoughtSignature of a function call comes back with that call, through the loop's own copies", async () => {
    const stub = scripted([
      json(answer([{ functionCall: { name: "lookup", args: {} }, thoughtSignature: "SIG-1" }])),
      json(answer([{ text: "done" }])),
    ]);
    const model = present(modelOn(stub.fetch).bindTools?.([TOOL]));
    const first = await model.invoke([new HumanMessage("go")]);
    const call = present(first.tool_calls?.[0]);

    // the agent loop keeps a message as its text and its tool calls: a rebuilt copy, then a masked one
    const kept = new AIMessage({ content: first.text, tool_calls: [call] });
    const masked = await maskedMessageOf(kept, (text: string) => Promise.resolve(text));
    await model.invoke([
      new HumanMessage("go"),
      masked,
      new ToolMessage({ tool_call_id: call.id ?? "", content: "found" }),
    ]);

    const modelTurn = (stub.seen[1]?.body?.contents as { role: string; parts: unknown[] }[])[1];
    expect(modelTurn).toEqual({
      role: "model",
      parts: [{ functionCall: { name: "lookup", args: {} }, thoughtSignature: "SIG-1" }],
    });
  });

  it("a streamed function call carries its signature too, whole after the chunks are merged", async () => {
    const stub = scripted([
      sse([
        {
          candidates: [
            {
              content: {
                parts: [
                  { functionCall: { name: "lookup", args: { a: 1 } }, thoughtSignature: "SIG-S" },
                ],
              },
              finishReason: "STOP",
            },
          ],
          responseId: "s1",
        },
      ]),
    ]);
    let whole;
    for await (const chunk of (await modelOn(stub.fetch)
      .bindTools?.([TOOL])
      .stream([new HumanMessage("go")])) ?? [])
      whole = whole === undefined ? chunk : whole.concat(chunk);

    expect(whole?.tool_calls?.[0]).toMatchObject({
      name: "lookup",
      gemini: { thoughtSignature: "SIG-S", model: "gemini-2.5-flash" },
    });
  });

  it("a signature is left off a call another model made, and off a call that was never signed", async () => {
    const stub = scripted([
      json(answer([{ functionCall: { name: "lookup", args: {} }, thoughtSignature: "SIG-1" }])),
      json(answer([{ text: "ok" }])),
    ]);
    const first = await present(modelOn(stub.fetch).bindTools?.([TOOL])).invoke([
      new HumanMessage("go"),
    ]);
    const signed = present(first.tool_calls?.[0]);
    const history = [
      new HumanMessage("go"),
      new AIMessage({
        content: "",
        tool_calls: [
          signed,
          // another dialect's call: it has no signature at all
          { name: "lookup", args: {}, id: "from-openai", type: "tool_call" as const },
        ],
      }),
      new ToolMessage({ tool_call_id: signed.id ?? "", content: "a" }),
      new ToolMessage({ tool_call_id: "from-openai", content: "b" }),
    ];

    // the fallback is another Gemini model: the signature is its predecessor's, not its own
    await present(
      modelOn(stub.fetch, { model: "gemini-2.5-flash-lite" }).bindTools?.([TOOL]),
    ).invoke(history);

    const parts = (stub.seen[1]?.body?.contents as { parts: unknown[] }[])[1]?.parts;
    expect(parts).toEqual([
      { functionCall: { name: "lookup", args: {} } },
      { functionCall: { name: "lookup", args: {} } },
    ]);
    expect(stub.seen[1]?.raw).not.toContain("SIG-1");
  });

  it("the thinking is billed as output, the cached tokens at the cache price: the ledger charges what the answer used", async () => {
    const stub = scripted([
      json(
        answer(
          [{ text: "long thought, short answer" }],
          {},
          {
            promptTokenCount: 1000,
            cachedContentTokenCount: 400,
            candidatesTokenCount: 50,
            thoughtsTokenCount: 450,
            totalTokenCount: 1500,
          },
        ),
      ),
    ]);
    const settings = settingsOf("studio-provider");

    const message = await modelOn(stub.fetch).invoke([new HumanMessage("think")]);
    const record = recordUsage("agent", settings, message);

    expect(record).toMatchObject({
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      costSource: CostSource.PriceTable,
    });
    // 600 uncached x $1 + 400 cached x $0.25 + 500 output x $4, per million
    expect(record.costUsd).toBeCloseTo((600 * 1 + 400 * 0.25 + 500 * 4) / 1_000_000, 12);
  });

  it("more cached tokens than prompt tokens is no usage: the answer fails, it is not charged as if it were fine", async () => {
    const stub = scripted([
      json(answer([{ text: "x" }], {}, { promptTokenCount: 10, cachedContentTokenCount: 11 })),
    ]);

    await expect(modelOn(stub.fetch as never).invoke([new HumanMessage("x")])).rejects.toThrow(
      "more cached tokens than prompt tokens",
    );
  });

  it.each([
    ["MAX_TOKENS", FinishReason.Length],
    ["SAFETY", FinishReason.ContentFilter],
    ["RECITATION", FinishReason.ContentFilter],
    ["PROHIBITED_CONTENT", FinishReason.ContentFilter],
  ])("finishReason %s reads as %s", async (finishReason, expected) => {
    const body = answer([{ text: "cut" }]);
    present((body.candidates as { finishReason: string }[])[0]).finishReason = finishReason;

    const message = await modelOn(scripted([json(body)]).fetch).invoke([new HumanMessage("x")]);

    expect(message.response_metadata).toMatchObject({ finish_reason: expected });
  });

  it("a prompt the model refused is a content filter with no text", async () => {
    const stub = scripted([
      json({ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 3 } }),
    ]);

    const message = await modelOn(stub.fetch).invoke([new HumanMessage("x")]);

    expect(message.text).toBe("");
    expect(message.response_metadata).toMatchObject({ finish_reason: "content_filter" });
  });

  it.each(["MALFORMED_FUNCTION_CALL", "OTHER", "UNEXPECTED_TOOL_CALL", undefined])(
    "finishReason %s is no answer: it fails the call, and the call's tokens are still charged",
    async (finishReason) => {
      const body = answer(
        [{ text: "half" }],
        {},
        { promptTokenCount: 20, candidatesTokenCount: 3, thoughtsTokenCount: 2 },
      );
      present((body.candidates as { finishReason?: string }[])[0]).finishReason = finishReason;

      const error = await modelOn(scripted([json(body)]).fetch as never)
        .invoke([new HumanMessage("x")])
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(GeminiFinishError);
      expect(partialSpendOf(error)?.usage).toEqual({
        inputTokens: 20,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
    },
  );
});
