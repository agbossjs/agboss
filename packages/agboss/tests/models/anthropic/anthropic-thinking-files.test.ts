import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { describe, expect, it } from "vitest";
import { FallbackChatModel } from "../../../src/models/fallback-chat-model.js";
import {
  ANTHROPIC_DIALECT,
  messagesForDialect,
} from "../../../src/models/anthropic/anthropic-strip.js";
import { messagesBodyOf, type WireInput } from "../../../src/models/anthropic/anthropic-wire.js";
import { ModelProviderInputError } from "../../../src/models/transport/input-error.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import {
  END,
  START,
  chatOn,
  fakeConnection,
  message,
  stream,
  textEvents,
  thinkingEvents,
  toolEvents,
} from "./anthropic.fixture.js";

const tool = {
  type: "function" as const,
  function: { name: "lookup", description: "d", parameters: { type: "object", properties: {} } },
};

class Asker extends BaseCallbackHandler {
  name = "asker";
  readonly lc_prefer_streaming = true;
}

describe("#1517 AC2: thinking across a tool loop", () => {
  const reasoning = Reasoning.on({ budget: { tokens: 3000 } });

  it("sends the signed thinking block back with the tool results, signature intact (not streamed)", async () => {
    const first = fakeConnection([
      message(
        [
          { type: "thinking", thinking: "I need the tool", signature: "SIG-1" },
          { type: "redacted_thinking", data: "ENC-1" },
          { type: "tool_use", id: "tu_1", name: "lookup", input: { q: 1 } },
        ],
        { stop_reason: "tool_use" },
      ),
    ]);
    const call = chatOn(first.connection, { reasoning }).bindTools([tool]);
    const turn = (await call.invoke([new HumanMessage("go")])) as AIMessage;
    expect(turn.content).toEqual([
      { type: "thinking", thinking: "I need the tool", signature: "SIG-1" },
      { type: "redacted_thinking", data: "ENC-1" },
    ]);

    const second = fakeConnection([message([{ type: "text", text: "done" }])]);
    const next = chatOn(second.connection, { reasoning }).bindTools([tool]);
    await next.invoke([
      new HumanMessage("go"),
      turn,
      new ToolMessage({ content: "found", tool_call_id: "tu_1" }),
    ]);

    const body = second.sent[0]?.body;
    expect(body?.thinking).toEqual({ type: "enabled", budget_tokens: 3000 });
    expect(body?.max_tokens).toBe(5000);
    expect(body?.messages?.[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I need the tool", signature: "SIG-1" },
        { type: "redacted_thinking", data: "ENC-1" },
        { type: "tool_use", id: "tu_1", name: "lookup", input: { q: 1 } },
      ],
    });
  });

  it("the same, streamed: the blocks the stream merged go back without their stream index", async () => {
    const first = fakeConnection([
      stream([
        START(),
        ...thinkingEvents(0, "I need ", "SIG-"),
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "2" },
        },
        ...toolEvents(1, "tu_1", "lookup", "{}"),
        ...END("tool_use"),
      ]),
    ]);
    const call = chatOn(first.connection, { reasoning }).bindTools([tool]);
    const turn = (await call.invoke([new HumanMessage("go")], {
      callbacks: [new Asker()],
    })) as AIMessage;

    const second = fakeConnection([message([{ type: "text", text: "done" }])]);
    await chatOn(second.connection, { reasoning })
      .bindTools([tool])
      .invoke([
        new HumanMessage("go"),
        turn,
        new ToolMessage({ content: "found", tool_call_id: "tu_1" }),
      ]);

    expect(second.sent[0]?.body.messages?.[1]?.content).toEqual([
      { type: "thinking", thinking: "I need ", signature: "SIG-2" },
      { type: "tool_use", id: "tu_1", name: "lookup", input: {} },
    ]);
  });

  it("omitted thinking (an empty text, a signature) goes back as the API wants it", async () => {
    const first = fakeConnection([
      stream([
        START(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "ONLY-SIG" },
        },
        ...textEvents("hi").map((event) => ({ ...event, index: 1 })),
        ...END(),
      ]),
    ]);
    const turn = (await chatOn(first.connection, { reasoning }).invoke([new HumanMessage("go")], {
      callbacks: [new Asker()],
    })) as AIMessage;

    const wire = messagesBodyOf({
      provider: "p",
      model: "m",
      maxTokens: 10,
      temperature: 0,
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      messages: [new HumanMessage("go"), turn, new HumanMessage("more")],
      tools: [],
      binding: {},
      stream: false,
    } satisfies WireInput);
    expect(wire.messages[1]?.content).toEqual([
      { type: "thinking", thinking: "", signature: "ONLY-SIG" },
      { type: "text", text: "hi" },
    ]);
  });
});

describe("#1517 AC2: thinking is stripped when another dialect reads the conversation", () => {
  const signed = new AIMessage({
    content: [
      { type: "thinking", thinking: "hmm", signature: "SIG" },
      { type: "redacted_thinking", data: "ENC" },
      { type: "text", text: "answer" },
    ],
    tool_calls: [{ id: "t1", name: "a", args: { x: 1 }, type: "tool_call" }],
    id: "m1",
    ...({ additional_kwargs: { k: 1 } } as Record<string, unknown>),
    response_metadata: { model: "x" },
    usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  });
  const human = new HumanMessage("hi");

  it("keeps everything else of the message, and its blocks for Anthropic", () => {
    const [kept, stripped] = [
      messagesForDialect([signed], ANTHROPIC_DIALECT)[0],
      messagesForDialect([signed], "openai-compatible")[0],
    ] as AIMessage[];

    expect(kept).toBe(signed);
    expect(stripped?.content).toEqual([{ type: "text", text: "answer" }]);
    expect(stripped).toMatchObject({
      id: "m1",
      tool_calls: [{ id: "t1", name: "a", args: { x: 1 }, type: "tool_call" }],
      additional_kwargs: { k: 1 },
      response_metadata: { model: "x" },
      usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    });
    expect(signed.content).toHaveLength(3);
  });

  it("strips for a transport (no dialect) too, and leaves messages without thinking as they are", () => {
    const plain = new AIMessage("plain");
    const blocks = new AIMessage({ content: [{ type: "text", text: "t" }] });
    const bare = new AIMessage({ content: [{ type: "thinking", thinking: "", signature: "s" }] });
    const out = messagesForDialect([human, plain, blocks, signed, bare], undefined);

    expect(out[0]).toBe(human);
    expect(out[1]).toBe(plain);
    expect(out[2]).toBe(blocks);
    expect((out[3] as AIMessage).content).toEqual([{ type: "text", text: "answer" }]);
    expect((out[4] as AIMessage).content).toEqual([]);
    expect((out[4] as AIMessage).id).toBeUndefined();
    expect((out[4] as AIMessage).usage_metadata).toBeUndefined();
  });

  /** A model of another dialect that records what it was sent. */
  class Capture extends BaseChatModel {
    readonly seen: BaseMessage[][] = [];
    _llmType(): string {
      return "capture";
    }
    _generate(messages: BaseMessage[]): Promise<ChatResult> {
      this.seen.push(messages);
      const reply = new AIMessage("from the other");
      return Promise.resolve({ generations: [{ text: "from the other", message: reply }] });
    }
  }

  it("a fallback that takes over mid-turn gets the conversation without Anthropic's blocks", async () => {
    const down = fakeConnection([new Response("{}", { status: 529 })]);
    const hop = new Capture({});
    const chain = new FallbackChatModel({
      primary: chatOn(down.connection),
      primaryDialect: ANTHROPIC_DIALECT,
      hops: [
        {
          chatModel: () => hop,
          model: "m",
          cost: undefined,
          provider: "openai",
          dialect: "openai-compatible",
        },
      ],
    });

    const answer = await chain.invoke([human, signed]);

    expect(answer.content).toBe("from the other");
    expect(hop.seen[0]?.[1]?.content).toEqual([{ type: "text", text: "answer" }]);
    // the primary was sent them: its own blocks, signature intact
    expect(down.sent[0]?.body.messages?.[1]?.content?.[0]).toEqual({
      type: "thinking",
      thinking: "hmm",
      signature: "SIG",
    });
  });

  it("a primary of another dialect never sees them, streamed or not; an Anthropic hop does", async () => {
    const primary = new Capture({});
    const hopFake = fakeConnection([message([{ type: "text", text: "claude" }])]);
    const chain = new FallbackChatModel({
      primary,
      primaryDialect: "openai-compatible",
      hops: [
        {
          chatModel: () => chatOn(hopFake.connection),
          model: "m",
          cost: undefined,
          provider: "anthropic",
          dialect: ANTHROPIC_DIALECT,
        },
      ],
    });

    await chain.invoke([human, signed]);
    const chunks: unknown[] = [];
    for await (const chunk of await chain.stream([human, signed])) chunks.push(chunk);
    expect(chunks.length).toBeGreaterThan(0);

    expect(primary.seen).toHaveLength(2);
    for (const seen of primary.seen)
      expect(seen[1]?.content).toEqual([{ type: "text", text: "answer" }]);
    expect(hopFake.sent).toHaveLength(0);
  });
});

describe("#1517 AC2: images and PDFs", () => {
  const wire = (...parts: object[]) =>
    messagesBodyOf({
      provider: "p",
      model: "m",
      maxTokens: 10,
      temperature: 0,
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      messages: [
        new HumanMessage([
          { type: "text", text: "look" },
          ...parts.map((part) => ({ type: "agboss_part", ...part })),
        ]),
      ],
      tools: [],
      binding: {},
      stream: false,
    }).messages[0]?.content;

  it("sends an image of a type the API reads as a base64 image block", () => {
    for (const mediaType of ["image/jpeg", "image/png", "image/gif", "image/webp"])
      expect(wire({ kind: "image", mediaType, data: "QUJD", detail: "high" })?.[1]).toEqual({
        type: "image",
        source: { type: "base64", media_type: mediaType, data: "QUJD" },
      });
  });

  it("sends a PDF as a document block, with its name as the title", () => {
    expect(
      wire({ kind: "file", mediaType: "application/pdf", data: "UERG", filename: "a.pdf" })?.[1],
    ).toEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "UERG" },
      title: "a.pdf",
    });
    expect(wire({ kind: "file", mediaType: "application/pdf", data: "UERG" })?.[1]).toEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "UERG" },
    });
  });

  it("refuses what the API has no block for, as an input the model cannot take", () => {
    const refused = (part: object): ModelProviderInputError => {
      try {
        wire(part);
      } catch (error) {
        return error as ModelProviderInputError;
      }
      throw new Error("not refused");
    };

    expect(refused({ kind: "image", mediaType: "image/svg+xml", data: "A" })).toMatchObject({
      kind: "image",
      mediaType: "image/svg+xml",
    });
    expect(refused({ kind: "file", mediaType: "text/csv", data: "A" })).toMatchObject({
      kind: "text",
      mediaType: "text/csv",
    });
    expect(refused({ kind: "audio", mediaType: "audio/wav", data: "A" })).toMatchObject({
      kind: "audio",
    });
    expect(refused({ kind: "video", mediaType: "video/mp4", data: "A" })).toMatchObject({
      kind: "video",
    });
    expect(refused({ kind: "image", mediaType: "application/pdf", data: "A" })).toMatchObject({
      kind: "file",
    });
  });
});
