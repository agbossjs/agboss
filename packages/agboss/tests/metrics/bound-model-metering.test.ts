/**
 * #1612 review I-1: an agent's call always goes through `bindTools(...)`, and a driver's chat model builds a new
 * instance there — its call is counted all the same, on every driver class, tools bound or not.
 */
import { describe, expect, it } from "vitest";
import { AIMessageChunk } from "../../src/langchain-adapter/messages.js";
import {
  BaseChatModel,
  ChatGenerationChunk,
  type ChatResult,
} from "../../src/langchain-adapter/models.js";
import type { CallAbout } from "../../src/models/calls/metered-call.js";
import { meteredChat } from "../../src/models/calls/metered-chat.js";
import { FallbackChatModel } from "../../src/models/fallback-chat-model.js";
import { LateModel } from "../../src/models/late-model.js";
import { LazyChatModel } from "../../src/models/lazy-chat-model.js";
import { TransportChatModel } from "../../src/models/transport/transport-chat-model.js";
import { AI_STUDIO, GeminiHandler } from "../../src/models/gemini/gemini-handler.js";
import { Reasoning } from "../../src/models/reasoning.js";
import { PromptCaching } from "../../src/models/prompt-caching.js";
import { systemClock } from "../../src/infrastructure/clock.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  chatOn as azureOn,
  completion,
  fakeConnection as azureConn,
} from "../models/azure/azure.fixture.js";
import {
  chatOn as bedrockOn,
  converse,
  fakeConnection as bedrockConn,
} from "../models/bedrock/bedrock.fixture.js";
import { answer, json, scripted, settingsOf } from "../models/gemini/gemini.fixture.js";

const about: CallAbout = { provider: "p", model: "m" };
const TOOL = {
  type: "function",
  function: { name: "lookup", description: "d", parameters: { type: "object", properties: {} } },
};

function meters() {
  const calls: { outcome: string; operation: string; ttftSeconds: number | undefined }[] = [];
  const clock = new VirtualClock();
  const live = {
    models: { call: (report: (typeof calls)[number]) => calls.push(report) },
    rag: {},
    clock,
  };
  return { calls, live: live as never };
}

const drivers: readonly (readonly [string, () => BaseChatModel])[] = [
  ["bedrock", () => bedrockOn(bedrockConn([converse([{ text: "hi" }])]).connection)],
  ["azure", () => azureOn(azureConn([completion({ content: "hi" })]).connection)],
  [
    "gemini",
    () => {
      const stub = scripted([json(answer([{ text: "hi" }]))]);
      return new GeminiHandler(AI_STUDIO).chat({
        settings: settingsOf("p"),
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection: {
          provider: "p",
          baseUrl: "https://x.test",
          apiKey: "K",
          fetch: stub.fetch,
          send: stub.fetch,
        },
      });
    },
  ],
  [
    "transport",
    () =>
      new TransportChatModel({
        provider: "p",
        settings: { model: "m", temperature: 0, maxTokens: 10 },
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        resilience: { provider: "p", timeout: 5000, clock: systemClock } as never,
        calls: () =>
          Promise.resolve({
            complete: () =>
              Promise.resolve({ text: "hi", usage: { inputTokens: 1, outputTokens: 1 } } as never),
          }),
      }),
  ],
  [
    "lazy",
    () =>
      new LazyChatModel(
        new LateModel(() =>
          Promise.resolve(bedrockOn(bedrockConn([converse([{ text: "hi" }])]).connection)),
        ),
        { ls_provider: "p", ls_model_type: "chat" },
      ),
  ],
];

describe("#1612 review I-1: a call of a tools-bound model is counted", () => {
  it.each(drivers)("%s: `bindTools(...).invoke` is one succeeded call", async (_name, make) => {
    const seen = meters();
    const model = meteredChat(make(), about, () => seen.live);

    await model.bindTools?.([TOOL]).invoke("hello");

    expect(seen.calls.map((call) => call.outcome)).toEqual(["succeeded"]);
  });

  it.each(drivers)("%s: a call without tools is one succeeded call", async (_name, make) => {
    const seen = meters();
    const model = meteredChat(make(), about, () => seen.live);

    await model.invoke("hello");

    expect(seen.calls.map((call) => call.outcome)).toEqual(["succeeded"]);
  });
});

/** A chat model that streams, and whose `bindTools` makes a new instance with the plain methods (as a driver's does). */
class Streaming extends BaseChatModel {
  _llmType(): string {
    return "streaming";
  }
  override bindTools(..._tools: unknown[]): Streaming {
    return new Streaming({});
  }
  _generate(): Promise<ChatResult> {
    return Promise.resolve({ generations: [] });
  }
  override async *_streamResponseChunks(): AsyncGenerator<ChatGenerationChunk> {
    await Promise.resolve();
    yield new ChatGenerationChunk({ text: "hi", message: new AIMessageChunk("hi") });
  }
}

describe("#1612 review I-1: a fallback chain's bound call", () => {
  it("is counted on the primary that answers it", async () => {
    const seen = meters();
    const primary = meteredChat(
      bedrockOn(bedrockConn([converse([{ text: "hi" }])]).connection),
      about,
      () => seen.live,
    );

    await new FallbackChatModel({ primary, hops: [] }).bindTools([TOOL]).invoke("hello");

    expect(seen.calls.map((call) => call.outcome)).toEqual(["succeeded"]);
  });
});

describe("#1612 review I-1: a streamed bound call", () => {
  it("is counted once, with the moment of its first content", async () => {
    const seen = meters();
    const model = meteredChat(new Streaming({}), about, () => seen.live);

    const chunks: unknown[] = [];
    for await (const chunk of await model.bindTools([TOOL]).stream("hello")) chunks.push(chunk);

    expect(seen.calls.map((call) => call.outcome)).toEqual(["succeeded"]);
    expect(seen.calls[0]?.ttftSeconds).toBeDefined();
  });
});

/** A chat model that cannot bind tools: `bindTools` is not defined on it. */
class Plain extends BaseChatModel {
  _llmType(): string {
    return "plain";
  }
  _generate(): Promise<ChatResult> {
    return Promise.resolve({ generations: [] });
  }
}

describe("#1612 review I-1: what a metered model keeps", () => {
  it("a model that cannot bind tools is left unable to", () => {
    const seen = meters();
    const model = meteredChat(new Plain({}), about, () => seen.live);

    expect(Reflect.get(model, "bindTools")).toBeUndefined();
  });

  it("a late model whose making failed makes again on the next call", async () => {
    let made = 0;
    const late = new LateModel(() => {
      made += 1;
      return made === 1 ? Promise.reject(new Error("not yet")) : Promise.resolve(new Plain({}));
    });

    await expect(late.get()).rejects.toThrow("not yet");
    const again = await late.get();

    expect(again).toBeInstanceOf(Plain);
    expect(made).toBe(2);
  });
});
