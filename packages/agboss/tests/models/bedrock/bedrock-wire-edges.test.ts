/**
 * #1618 AC1, AC3 and AC4: the edges of the wire a Bedrock driver writes and reads — each branch of the cache planner, the
 * capabilities by id, the conversation, the reasoning fields, the request body's optional keys, the errors and the
 * connection's settings — pinned one by one.
 */
import { describe, expect, it } from "vitest";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "../../../src/langchain-adapter/index.js";
import type { ModelCapabilities } from "../../../src/models/capabilities.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { blockOfPart } from "../../../src/models/content.js";
import { withCachePoints } from "../../../src/models/bedrock/bedrock-cache-plan.js";
import { bedrockCapabilitiesOf } from "../../../src/models/bedrock/bedrock-capabilities.js";
import { regionOf, resolvedAwsAuthOf } from "../../../src/models/bedrock/bedrock-connection.js";
import { bedrockEndpointOf } from "../../../src/models/bedrock/bedrock-drivers.js";
import { embeddingFamilyOf } from "../../../src/models/bedrock/bedrock-embedding-family.js";
import { BedrockError, errorOfResponse } from "../../../src/models/bedrock/bedrock-errors.js";
import { eventsOf } from "../../../src/models/bedrock/bedrock-frames.js";
import { conversationOf } from "../../../src/models/bedrock/bedrock-messages.js";
import { wireBlockOfPart } from "../../../src/models/bedrock/bedrock-parts.js";
import { messageOfResponse } from "../../../src/models/bedrock/bedrock-response.js";
import { MessageAssembly } from "../../../src/models/bedrock/bedrock-stream.js";
import {
  lacksThinkingToContinue,
  thinkingFieldsOf,
} from "../../../src/models/bedrock/bedrock-thinking.js";
import {
  CACHE_POINT,
  isRecord,
  type ConverseBody,
  type WireMessage,
} from "../../../src/models/bedrock/bedrock-types.js";
import { usageMetadataOf } from "../../../src/models/bedrock/bedrock-usage.js";
import { converseBodyOf, type WireInput } from "../../../src/models/bedrock/bedrock-wire.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { CachedPart, CacheRetention, PromptCaching, Reasoning } from "../../../src/models/index.js";
import { encodeAwsFrame } from "../../cloud/aws-event-stream-encoder.js";
import { BASE_URL, MODEL, eventStream, drain } from "./bedrock.fixture.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/index.js";

import { seconds } from "../../../src/units/index.js";
/** Keys held in secrets: the descriptor of a driver that signs with keys. */
const KEYS_AUTH = AwsAuth.credentials({
  accessKeyId: secret("AWS_ACCESS_KEY_ID"),
  secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
});

const POINT = { cachePoint: { type: "default" } };
const bodyOf = (fields: Partial<ConverseBody>): ConverseBody => ({
  messages: [],
  inferenceConfig: {},
  ...fields,
});
const only = (...parts: CachedPart[]) => PromptCaching.on({ cachedParts: parts });
const user = (text: string): WireMessage => ({ role: "user", content: [{ text }] });
const assistant = (text: string): WireMessage => ({ role: "assistant", content: [{ text }] });
const marked = (text: string): WireMessage => ({
  role: "user",
  content: [{ text }, CACHE_POINT],
});

describe("#1618 AC1: where a cache checkpoint goes", () => {
  it("a retention Converse cannot keep is refused naming it", () => {
    expect(() =>
      withCachePoints(bodyOf({}), PromptCaching.on({ retention: CacheRetention.OneHour })),
    ).toThrow(ConfigError.PromptCaching);
    expect(() =>
      withCachePoints(bodyOf({}), PromptCaching.on({ retention: CacheRetention.OneDay })),
    ).toThrow("Bedrock caches for 5m, not 24h");
  });

  it("a checkpoint follows the last block that can carry one: not an empty text, not another checkpoint, not reasoning", () => {
    const point = { cachePoint: { type: "other" } };
    const reasoning = { reasoningContent: { redactedContent: "x" } };

    const system = (blocks: Record<string, unknown>[]) =>
      withCachePoints(bodyOf({ system: blocks }), only(CachedPart.SystemPrompt)).system;

    expect(system([{ text: "a" }, { text: "" }])).toEqual([
      { text: "a" },
      CACHE_POINT,
      { text: "" },
    ]);
    expect(system([{ text: "a" }, point])).toEqual([{ text: "a" }, CACHE_POINT, point]);
    expect(system([{ text: "a" }, reasoning])).toEqual([{ text: "a" }, CACHE_POINT, reasoning]);
    expect(system([{ text: "a" }, { image: { format: "png" } }])).toEqual([
      { text: "a" },
      { image: { format: "png" } },
      CACHE_POINT,
    ]);
    expect(system([{ text: "" }, reasoning])).toEqual([{ text: "" }, reasoning]);
  });

  it("the history's two checkpoints are the newest message and the last assistant message before it", () => {
    const history = (messages: WireMessage[]) =>
      withCachePoints(bodyOf({ messages }), only(CachedPart.History)).messages.map((message) =>
        message.content.length === 2 ? "marked" : "plain",
      );

    expect(history([assistant("a"), user("b"), user("c")])).toEqual(["marked", "plain", "marked"]);
    expect(history([assistant("a"), user("b"), assistant("c")])).toEqual([
      "marked",
      "plain",
      "marked",
    ]);
    expect(history([user("a"), assistant("b"), user("c")])).toEqual(["plain", "marked", "marked"]);
    expect(history([user("a"), user("b"), user("c")])).toEqual(["plain", "plain", "marked"]);
    expect(history([marked("a")])).toEqual(["plain"]);
  });
});

describe("#1618 AC4: the capabilities of an id that only looks like a family", () => {
  const capabilities = (model: string, known?: readonly string[]) =>
    bedrockCapabilitiesOf(model, known);

  it.each([
    ["x.anthropic.claude-3-7", (found?: ModelCapabilities) => found],
    ["x.amazon.nova-pro-v1:0", (found?: ModelCapabilities) => found],
    [
      "deepseek.x-anthropic.claude-3-7",
      (found?: ModelCapabilities) => found?.promptCaching?.supported,
    ],
    [
      "anthropic.claude-x.anthropic.claude-sonnet-4",
      (found?: ModelCapabilities) => found?.reasoning?.budget,
    ],
    [
      "anthropic.claude-x.anthropic.claude-3-7",
      (found?: ModelCapabilities) => found?.promptCaching?.supported,
    ],
    [
      "meta.llama-x.amazon.nova-micro",
      (found?: ModelCapabilities) => found?.promptCaching?.supported,
    ],
    [
      "meta.llama-x.amazon.nova-premier",
      (found?: ModelCapabilities) => found?.reasoning?.supported,
    ],
  ])("%s is told from the start of its id, never from the middle", (model, read) => {
    const found = read(capabilities(model));

    expect(found === undefined || found === false).toBe(true);
  });

  it("inputs are told from the start of the id too", () => {
    expect(capabilities("meta.llama-x.amazon.nova-lite")?.inputs).toEqual(["text"]);
    expect(capabilities("deepseek.x.meta.llama4")?.inputs).toEqual(["text"]);
  });

  it("an ARN is told from its start: one with something before it is no ARN, listed or not", () => {
    const arn = "x-arn:aws:bedrock:us-east-1:1:custom-model/a";

    expect(capabilities(arn, [arn])).toBeUndefined();
    expect(capabilities("arn:aws:bedrock:us-east-1:1:custom-model/a", undefined)).toBeUndefined();
  });

  it("a model with no reasoning says so in full, and one no family serves is none", () => {
    expect(capabilities("meta.llama3-1-8b-instruct-v1:0")?.reasoning).toEqual({
      supported: false,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(capabilities("amaus.zon.titan")).toBeUndefined();
  });

  it("an embedding family is told from the start of the id too", () => {
    expect(embeddingFamilyOf("amazon.nova-2-multimodal-embeddings-v1:0")).toBe("nova");
    expect(embeddingFamilyOf("global.amazon.nova-2-multimodal-embeddings-v1:0")).toBe("nova");
    expect(embeddingFamilyOf("x.amazon.nova-embed")).toBeUndefined();
    expect(embeddingFamilyOf("amaus.zon.titan-embed-text-v2:0")).toBeUndefined();
  });
});

describe("#1618 AC1: the connection's settings", () => {
  const connection = (fields: Partial<ProviderConnection> = {}): ProviderConnection => ({
    provider: "bedrock-test",
    baseUrl: BASE_URL,
    apiKey: undefined,
    fetch,
    send: fetch,
    ...fields,
  });

  it("an IAM auth is the role's settings, none needed from the connection", () => {
    expect(resolvedAwsAuthOf(AwsAuth.iam(), connection())).toStrictEqual({
      kind: "iam",
      roleArn: undefined,
      externalId: undefined,
      roleSessionName: undefined,
      metadataTimeout: undefined,
      exchangeTimeout: undefined,
    });
    expect(
      resolvedAwsAuthOf(
        AwsAuth.iam({ metadataTimeout: seconds(2), exchangeTimeout: seconds(20) }),
        connection(),
      ),
    ).toMatchObject({ metadataTimeout: 2_000, exchangeTimeout: 20_000 });
    expect(
      resolvedAwsAuthOf(
        AwsAuth.iam(),
        connection({ parameters: { roleArn: "r", externalId: "e", roleSessionName: "s" } }),
      ),
    ).toEqual({ kind: "iam", roleArn: "r", externalId: "e", roleSessionName: "s" });
  });

  it("keys need both the access key and the secret, each missing one refused", () => {
    const keys = (secrets: Record<string, string>) =>
      resolvedAwsAuthOf(KEYS_AUTH, connection({ secrets }));

    expect(() => keys({ accessKeyId: "K" })).toThrow(/AwsAuth.credentials has no access key/);
    expect(() => keys({ secretAccessKey: "S" })).toThrow(/AwsAuth.credentials has no access key/);
    expect(() => resolvedAwsAuthOf(KEYS_AUTH, connection())).toThrow(ConfigError.ModelProvider);
    expect(keys({ accessKeyId: "K", secretAccessKey: "S" })).toEqual({
      kind: "credentials",
      keys: { accessKeyId: "K", secretAccessKey: "S" },
    });
  });

  it("a region is a whole region name, from the first letter to the last digit", () => {
    const region = (name: string | undefined) =>
      regionOf(connection({ parameters: name === undefined ? {} : { region: name } }));

    expect(region("us-east-1")).toBe("us-east-1");
    expect(region("us-gov-west-1")).toBe("us-gov-west-1");
    for (const bad of [undefined, "1us-east-1", "us-east-1x", "useast1", "us-1", "us-east-12x"])
      expect(() => region(bad)).toThrow(/the AWS region is missing or not a region name/);
    expect(() => regionOf(connection())).toThrow(/the AWS region is missing/);
  });

  it("the runtime endpoint is the region's, and a name that is not a whole region is refused", () => {
    expect(bedrockEndpointOf({ region: "us-gov-west-1" })).toBe(
      "https://bedrock-runtime.us-gov-west-1.amazonaws.com",
    );
    expect(bedrockEndpointOf({ region: "cn-north-1" })).toBe(
      "https://bedrock-runtime.cn-north-1.amazonaws.com.cn",
    );
    for (const bad of ["1us-east-1", "us-east-1x", "useast1", "us-1"])
      expect(() => bedrockEndpointOf({ region: bad })).toThrow(/region is not a region name/);
    expect(() => bedrockEndpointOf({})).toThrow(ConfigError.ModelProvider);
  });
});

describe("#1618 AC1: the conversation, block by block", () => {
  const refusal = (message: BaseMessage | Record<string, unknown>): string => {
    try {
      conversationOf([message as BaseMessage], "p");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError.ModelProvider);
      return (error as Error).message;
    }
    return "sent";
  };

  it("a refusal is a ConfigError.ModelProvider naming the provider and what it cannot send", () => {
    expect(refusal({ type: "function", content: "x" })).toBe(
      'p: the Bedrock driver cannot send a "function" message',
    );
  });

  it("a text block is one whose type is text and whose text is a string, in a user's message and an assistant's", () => {
    expect(refusal(new HumanMessage({ content: [{ type: "text" }] }))).toContain(
      'a "text" content block',
    );
    expect(refusal(new HumanMessage({ content: [{ type: "foo", text: "x" }] }))).toContain(
      'a "foo" content block',
    );
    expect(refusal(new AIMessage({ content: [{ type: "text" }] }))).toContain(
      'a "text" content block of an assistant message',
    );
    expect(refusal(new AIMessage({ content: [{ type: "foo", text: "x" }] }))).toContain(
      'a "foo" content block of an assistant message',
    );
  });

  it("a text block that carries a signature or data is no reasoning: only a thinking block is", () => {
    const { messages } = conversationOf(
      [
        new AIMessage({
          content: [
            { type: "text", text: "a", signature: "SIG", thinking: "t" },
            { type: "text", text: "b", data: "d" },
          ],
        }),
      ],
      "p",
    );

    expect(messages).toEqual([{ role: "assistant", content: [{ text: "ab" }] }]);
  });

  it("a tool call with no id (not an empty one) is refused, and an assistant message with no tool calls at all is its text", () => {
    expect(
      refusal({
        type: "ai",
        content: "",
        tool_calls: [{ name: "a", args: {}, type: "tool_call" }],
      }),
    ).toContain("a tool call without an id");
    // a message as plain data, not an instance of its class
    const plain: unknown = { type: "ai", content: "x" };
    expect(conversationOf([plain as BaseMessage], "p")).toEqual({
      system: [],
      messages: [{ role: "assistant", content: [{ text: "x" }] }],
    });
  });

  it("a message with no content is dropped even beside one of another role", () => {
    const { messages } = conversationOf([new HumanMessage("a"), new AIMessage("")], "p");

    expect(messages).toEqual([{ role: "user", content: [{ text: "a" }] }]);
  });

  it("a user message's tool results come before its other blocks, the assistant's blocks keep their order", () => {
    const { messages } = conversationOf(
      [
        new AIMessage({
          content: "t",
          tool_calls: [{ id: "a", name: "n", args: {}, type: "tool_call" }],
        }),
        new HumanMessage("note"),
        new ToolMessage({ content: "r", tool_call_id: "a" }),
      ],
      "p",
    );

    expect(messages[1]?.content).toEqual([
      { toolResult: { toolUseId: "a", content: [{ text: "r" }] } },
      { text: "note" },
    ]);
    expect(messages[0]?.content.map((block) => Object.keys(block)[0])).toEqual(["text", "toolUse"]);
  });

  it("a file part with no name is the document named document", () => {
    const part = (filename?: string) =>
      wireBlockOfPart({
        kind: "file",
        mediaType: "application/pdf",
        data: "QQ==",
        ...(filename === undefined ? {} : { filename }),
      });

    expect(part()).toEqual({
      document: { format: "pdf", name: "document", source: { bytes: "QQ==" } },
    });
    expect(part("a__b.pdf")).toMatchObject({ document: { name: "a b" } });
    expect(blockOfPart({ kind: "image", mediaType: "image/png", data: "QQ==" })).toBeDefined();
  });
});

describe("#1618 AC1: the reasoning fields", () => {
  it("Claude with reasoning on and neither a budget nor an effort is refused as one that wants a budget", () => {
    const refusal = () =>
      thinkingFieldsOf("anthropic.claude-sonnet-4", { kind: "on" } as never, 100, true);

    expect(refusal).toThrow(ConfigError.Reasoning);
    expect(refusal).toThrow("a Claude model on Bedrock takes a thinking budget (and no effort)");
  });

  it("Nova with reasoning on and nothing asked is refused as one that wants an effort", () => {
    expect(() =>
      thinkingFieldsOf("amazon.nova-2-lite", { kind: "on" } as never, 100, true),
    ).toThrow(/a Nova model takes a reasoning effort of low, medium or high/);
  });

  it("a tool turn lacks its thinking when its assistant message holds nothing, and when any block of its results is a result", () => {
    const results: WireMessage = {
      role: "user",
      content: [{ text: "note" }, { toolResult: { toolUseId: "a", content: [] } }],
    };

    expect(lacksThinkingToContinue([{ role: "assistant", content: [] }, results])).toBe(true);
    expect(lacksThinkingToContinue([assistant("a"), results])).toBe(true);
    expect(
      lacksThinkingToContinue([
        { role: "assistant", content: [{ reasoningContent: { redactedContent: "x" } }] },
        results,
      ]),
    ).toBe(false);
    expect(lacksThinkingToContinue([assistant("a"), user("b")])).toBe(false);
  });
});

describe("#1618 AC1: the request body keeps only the keys it has", () => {
  const input = (fields: Partial<WireInput> = {}): WireInput => ({
    provider: "p",
    model: MODEL,
    maxTokens: 10,
    temperature: 0.5,
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    messages: [new HumanMessage("hi")],
    tools: [],
    binding: {},
    ...fields,
  });
  const tool = {
    type: "function" as const,
    function: { name: "t", description: "t", parameters: { type: "object", properties: {} } },
  };

  it("a bare request is its messages and its inference config, no key more", () => {
    const body = converseBodyOf(input());

    expect(Object.keys(body)).toEqual(["messages", "inferenceConfig"]);
    expect(body.inferenceConfig).toEqual({ maxTokens: 10, temperature: 0.5 });
  });

  it("a tool choice with no tools bound is no choice (and 'none' no refusal); with tools it rides beside them", () => {
    const none = converseBodyOf(input({ binding: { tool_choice: "none" } }));
    const auto = converseBodyOf(input({ tools: [tool] }));
    const any = converseBodyOf(input({ tools: [tool], binding: { tool_choice: "any" } }));

    expect(none.toolConfig).toBeUndefined();
    expect(Object.keys(auto.toolConfig ?? {})).toEqual(["tools"]);
    expect(any.toolConfig?.toolChoice).toEqual({ any: {} });
    expect(() =>
      converseBodyOf(input({ tools: [tool], binding: { tool_choice: "none" } })),
    ).toThrow(/no tool choice "none"/);
  });

  it("a system prompt, a guardrail and reasoning fields are keys when they are there", () => {
    const full = converseBodyOf(
      input({
        messages: [new HumanMessage("hi")],
        reasoning: Reasoning.on({ budget: { tokens: 2048 } }),
        guardrail: { guardrailIdentifier: "g", guardrailVersion: "1" },
      }),
    );

    expect(full.additionalModelRequestFields).toEqual({
      thinking: { type: "enabled", budget_tokens: 2048 },
    });
    expect(full.guardrailConfig).toEqual({ guardrailIdentifier: "g", guardrailVersion: "1" });
    expect(Object.keys(converseBodyOf(input())).includes("guardrailConfig")).toBe(false);
  });
});

describe("#1618 AC1: usage, records and the answer's shape", () => {
  it("total tokens are input and output added, the cache split kept", () => {
    expect(
      usageMetadataOf({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
      }),
    ).toEqual({
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_token_details: { cache_read: 3, cache_creation: 2 },
    });
  });

  it("only an object that is no list and no null is a record", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });

  it("a tool call of an answer is a tool_call with its id, name and arguments; thinking without a signature has none", () => {
    const { message } = messageOfResponse(
      {
        output: {
          message: {
            role: "assistant",
            content: [
              { reasoningContent: { reasoningText: { text: "hm" } } },
              { toolUse: { toolUseId: "a", name: "n", input: { x: 1 } } },
            ],
          },
        },
        stopReason: "tool_use",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      "p",
      MODEL,
    );

    expect(message.tool_calls).toStrictEqual([
      { id: "a", name: "n", args: { x: 1 }, type: "tool_call" },
    ]);
    expect(message.content).toStrictEqual([{ type: "thinking", thinking: "hm" }]);
  });
});

describe("#1618 AC1: errors, in each word", () => {
  it("an empty error type header is no type: the body's __type is, else unknown", async () => {
    const answer = (body: unknown) =>
      errorOfResponse(Response.json(body, { status: 400, headers: { "x-amzn-errortype": "" } }));

    expect(await answer({ __type: "com.amazon#ValidationException", message: "m" })).toMatchObject({
      type: "ValidationException",
    });
    expect(await answer({})).toMatchObject({ type: "UnknownError" });
    expect(await answer({})).toBeInstanceOf(BedrockError);
  });
});

describe("#1618 AC1 and AC5: frames and the stream assembled, edge by edge", () => {
  it("an event frame with no event type is an event of the empty type", async () => {
    const events = await drain(eventsOf(eventStream([encodeAwsFrame({ payload: "{}" })])));

    expect(events).toEqual([{ type: "", payload: {} }]);
  });

  it("a frame whose payload is no JSON is a stream that cannot be read, said so", async () => {
    await expect(
      drain(eventsOf(eventStream([encodeAwsFrame({ eventType: "x", payload: "no" })]))),
    ).rejects.toThrow("a frame's payload is not JSON");
  });

  it("an event whose payload is no object does not start the message", () => {
    const assembly = new MessageAssembly("p", "m", 5);

    expect(assembly.handle({ type: "messageStart", payload: null })).toBeUndefined();
    expect(assembly.handle({ type: "messageStart", payload: "x" })).toBeUndefined();
    expect(assembly.spent).toBeUndefined();
    assembly.handle({ type: "messageStart", payload: {} });
    expect(assembly.spent).toEqual({
      usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });

  it("a block with no index is the first, a reasoning chunk has no text, and an answer after redacted thinking is blocks", () => {
    const assembly = new MessageAssembly("p", "m", 1);
    const delta = (fields: Record<string, unknown>) =>
      assembly.handle({ type: "contentBlockDelta", payload: { delta: fields } });

    const redacted = delta({ reasoningContent: { redactedContent: "r" } });
    const answer = delta({ text: "a" });

    expect(redacted?.text).toBe("");
    expect(redacted?.message.content).toEqual([{ type: "redacted_thinking", data: "r", index: 0 }]);
    expect(answer?.message.content).toEqual([{ type: "text", text: "a", index: 0 }]);
    expect(delta({ reasoningContent: { text: "t" } })?.text).toBe("");
    expect(delta({ toolUse: { input: "{" } })?.message).toMatchObject({
      tool_call_chunks: [{ args: "{", index: 0 }],
    });
  });

  it("an answer after reasoning text is blocks too", () => {
    const assembly = new MessageAssembly("p", "m", 1);
    const delta = (fields: Record<string, unknown>) =>
      assembly.handle({
        type: "contentBlockDelta",
        payload: { contentBlockIndex: 2, delta: fields },
      });

    delta({ reasoningContent: { text: "t" } });

    expect(delta({ text: "a" })?.message.content).toEqual([{ type: "text", text: "a", index: 2 }]);
  });

  it("metadata before a message started is a stream that cannot be accounted, said so", () => {
    expect(() =>
      new MessageAssembly("p", "m", 1).handle({ type: "metadata", payload: { usage: {} } }),
    ).toThrow("the stream's metadata came before a message started");
  });
});
