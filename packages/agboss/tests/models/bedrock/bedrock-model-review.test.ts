/**
 * #1609, the review of the model layer: a Bedrock model with a fallback keeps its own thinking in a tool loop and is
 * never sent another dialect's; documents have names of their own; refused AWS keys are the provider's failure; an
 * hour of caching is asked for and priced.
 */
import { describe, expect, it } from "vitest";
import { exceptionTypeOf } from "../../../src/cloud/aws-exception-status.js";
import { AwsCredentialSource } from "../../../src/cloud/aws-credentials.js";
import { recordUsage } from "../../../src/finops/usage.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "../../../src/langchain-adapter/index.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { blockOfPart } from "../../../src/models/content.js";
import { writtenBy } from "../../../src/models/fallback.js";
import { FallbackChatModel } from "../../../src/models/fallback-chat-model.js";
import { conversationOf } from "../../../src/models/bedrock/bedrock-messages.js";
import { BedrockTransport } from "../../../src/models/bedrock/bedrock-transport.js";
import { CacheRetention, PromptCaching, Reasoning } from "../../../src/models/index.js";
import { refusalOfStatus } from "../../../src/models/model-failure.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds, usd } from "../../../src/units/index.js";
import { credentialsJson, isoIn } from "../../cloud/cloud.fixture.js";
import { chatOn as claudeOn } from "../anthropic/anthropic.fixture.js";
import { instanceCalls } from "../gateway.js";
import {
  BASE_URL,
  END,
  KEYS,
  MODEL,
  PRICE,
  REGION,
  START,
  apiError,
  chatOn,
  converse,
  eventStream,
  fakeConnection,
  thinkingFrames,
  toolFrames,
  usageOf,
} from "./bedrock.fixture.js";

const tool = {
  type: "function",
  function: { name: "look", description: "d", parameters: { type: "object", properties: {} } },
};
const reasoning = Reasoning.on({ budget: { tokens: 2048 } });
const question = new HumanMessage("q");
const result = new ToolMessage({ tool_call_id: "t1", content: "r" });
const reasoningBlock = { reasoningContent: { reasoningText: { text: "hm", signature: "SIG" } } };
const toolUse = { toolUse: { toolUseId: "t1", name: "look", input: {} } };
const budget = { thinking: { type: "enabled", budget_tokens: 2048 } };

describe("#1609: the thinking of a Bedrock model with a fallback", () => {
  const chainOn = (connection: Parameters<typeof chatOn>[0]) =>
    new FallbackChatModel({
      primary: chatOn(connection, { reasoning }),
      primaryDialect: "bedrock",
      hops: [],
    }).bindTools([tool]);

  it("goes back with the tool results, so the budget holds for the whole tool loop", async () => {
    const { connection, sent } = fakeConnection([
      converse([reasoningBlock, toolUse], { stopReason: "tool_use" }),
      converse([{ text: "ok" }]),
    ]);
    const chain = chainOn(connection);

    const move = await chain.invoke([question]);
    await chain.invoke([question, move, result]);

    expect(sent[1]?.body.messages?.[1]).toEqual({
      role: "assistant",
      content: [reasoningBlock, toolUse],
    });
    expect(sent[1]?.body.additionalModelRequestFields).toEqual(budget);
  });

  it("goes back after a streamed move too", async () => {
    const { connection, sent } = fakeConnection([
      eventStream([
        START(),
        ...thinkingFrames(0, "hm", "SIG"),
        ...toolFrames(1, "t1", "look", "{}"),
        ...END("tool_use"),
      ]),
      converse([{ text: "ok" }]),
    ]);
    const chain = chainOn(connection);
    const moves: BaseMessage[] = [];
    for await (const chunk of await chain.stream([question])) moves.push(chunk);

    await chain.invoke([question, ...moves, result]);

    expect(moves).toHaveLength(1);
    expect(sent[1]?.body.messages?.[1]).toEqual({
      role: "assistant",
      content: [reasoningBlock, toolUse],
    });
    expect(sent[1]?.body.additionalModelRequestFields).toEqual(budget);
  });

  it("another dialect's block, or one with no known writer, is not sent to Bedrock", async () => {
    const { connection, sent } = fakeConnection([() => converse([{ text: "ok" }])]);
    const chain = chainOn(connection);
    const move = (writer: object) =>
      new AIMessage({
        content: [{ type: "thinking", thinking: "hm", signature: "CLAUDE", ...writer }],
        tool_calls: [{ id: "t1", name: "look", args: {} }],
      });

    await chain.invoke([question, move({ writer: "anthropic" }), result]);
    await chain.invoke([question, move({}), result]);

    for (const request of sent) {
      expect(request.body.messages?.[1]).toEqual({ role: "assistant", content: [toolUse] });
      expect(request.body).not.toHaveProperty("additionalModelRequestFields");
    }
  });

  it("an Anthropic hop that takes over mid-loop is not sent Bedrock's block", async () => {
    const bedrock = fakeConnection([
      converse([reasoningBlock, toolUse], { stopReason: "tool_use" }),
      () => apiError(503, "ServiceUnavailableException"),
    ]);
    const claude = fakeConnection([new Response("{}", { status: 400 })]);
    const chain = new FallbackChatModel({
      primary: chatOn(bedrock.connection, { reasoning }),
      primaryDialect: "bedrock",
      hops: [
        {
          chatModel: () => claudeOn(claude.connection),
          model: "m",
          cost: undefined,
          provider: "anthropic",
          dialect: "anthropic",
        },
      ],
    }).bindTools([tool]);

    const move = await chain.invoke([question]);
    await expect(chain.invoke([question, move, result])).rejects.toThrow();

    expect(claude.sent).toHaveLength(1);
    expect(claude.sent[0]?.body.messages?.[1]?.content).toMatchObject([
      { type: "tool_use", id: "t1" },
    ]);
    expect(claude.sent[0]?.bodyText).not.toContain("SIG");
  });

  it("the mark changes the thinking blocks alone, and nothing of a message without them", () => {
    const plain = new AIMessage("text");
    const blocks = new AIMessage({ content: [{ type: "text", text: "a" }] });
    const human = new HumanMessage({ content: [{ type: "thinking", thinking: "x" }] });
    const thought = new AIMessage({
      id: "m1",
      content: [
        { type: "redacted_thinking", data: "ENC" },
        { type: "text", text: "a" },
      ],
      invalid_tool_calls: [{ id: "bad", name: "look", args: "{", error: "no JSON" }],
      response_metadata: { model: "m" },
      usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    });

    for (const message of [plain, blocks, human])
      expect(writtenBy(message, "bedrock")).toBe(message);
    expect(writtenBy(thought, undefined)).toBe(thought);
    expect(writtenBy(thought, "bedrock")).toMatchObject({
      id: "m1",
      content: [
        { type: "redacted_thinking", data: "ENC", writer: "bedrock" },
        { type: "text", text: "a" },
      ],
      invalid_tool_calls: [{ id: "bad", name: "look", args: "{", error: "no JSON" }],
      response_metadata: { model: "m" },
      usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    });
  });
});

describe("#1609: the names of a request's documents", () => {
  const pdf = (filename?: string) =>
    blockOfPart({
      kind: "file",
      mediaType: "application/pdf",
      data: "QQ==",
      ...(filename === undefined ? {} : { filename }),
    });
  const wireOf = (messages: BaseMessage[]) => conversationOf(messages, "p").messages;
  const namesIn = (messages: BaseMessage[]): string[] =>
    [...JSON.stringify(wireOf(messages)).matchAll(/"name":"([^"]*)"/g)].map((name) =>
      String(name[1]),
    );

  it("a repeated name gets the next free number, in the order the documents come", () => {
    expect(
      namesIn([
        new HumanMessage({ content: [pdf("a.pdf"), pdf("a (2).pdf"), pdf("a.pdf"), pdf("b.pdf")] }),
        new AIMessage("ok"),
        new HumanMessage({ content: [pdf("a.pdf"), pdf(), pdf()] }),
      ]),
    ).toEqual(["a", "a (2)", "a (3)", "b", "a (4)", "document", "document (2)"]);
  });

  it("a tool result's documents share the names, and its status stays", () => {
    const [, , last] = wireOf([
      new HumanMessage({ content: [pdf("a.pdf")] }),
      new AIMessage({ content: "", tool_calls: [{ id: "t1", name: "look", args: {} }] }),
      new ToolMessage({ tool_call_id: "t1", content: [pdf("a.pdf")], status: "error" }),
    ]);

    expect(last).toEqual({
      role: "user",
      content: [
        {
          toolResult: {
            toolUseId: "t1",
            content: [{ document: { format: "pdf", name: "a (2)", source: { bytes: "QQ==" } } }],
            status: "error",
          },
        },
      ],
    });
  });

  it("a conversation that goes on sends what it already sent byte for byte", () => {
    const before = [new HumanMessage({ content: [pdf("a.pdf"), pdf("a.pdf")] })];
    const after = [...before, new AIMessage("ok"), new HumanMessage({ content: [pdf("a.pdf")] })];

    expect(JSON.stringify(wireOf(after)[0])).toBe(JSON.stringify(wireOf(before)[0]));
  });
});

describe("#1609: AWS keys the service refuses", () => {
  const REFUSED = [
    "UnrecognizedClientException",
    "InvalidSignatureException",
    "ExpiredTokenException",
  ];
  const backed = (reply: () => Response) => {
    const backup = fakeConnection([converse([{ text: "from the fallback" }])]);
    const chain = new FallbackChatModel({
      primary: chatOn(fakeConnection([reply]).connection),
      primaryDialect: "bedrock",
      hops: [
        {
          chatModel: () => chatOn(backup.connection),
          model: "m",
          cost: undefined,
          provider: "backup",
          dialect: "bedrock",
        },
      ],
    });
    return { chain, backup };
  };

  it.each(REFUSED)("%s sends the call to the fallback", async (type) => {
    const { chain, backup } = backed(() => apiError(403, type));

    expect((await chain.invoke([question])).text).toBe("from the fallback");
    expect(backup.sent).toHaveLength(1);
  });

  it("AccessDeniedException is a refusal of the request: the fallback is not asked", async () => {
    const { chain, backup } = backed(() => apiError(403, "AccessDeniedException"));

    await expect(chain.invoke([question])).rejects.toMatchObject({
      status: 403,
      type: "AccessDeniedException",
    });
    expect(backup.sent).toHaveLength(0);
  });

  it("the type is read from the header first, else from the body's __type, without its namespace or address", () => {
    const typeOf = (header: string | undefined, body: unknown) =>
      exceptionTypeOf(
        new Headers(header === undefined ? {} : { "x-amzn-errortype": header }),
        body,
      );

    expect(typeOf("A:http://x#y", { __type: "B" })).toBe("A");
    expect(typeOf("com.amazon#A:http://x", undefined)).toBe("A");
    expect(typeOf("", { __type: "com.amazon#B" })).toBe("B");
    expect(typeOf(undefined, { __type: 5 })).toBeUndefined();
    expect(typeOf(undefined, null)).toBeUndefined();
    expect(typeOf(undefined, "text")).toBeUndefined();
  });

  it("only a 403 or a 404 is read by its type", () => {
    expect(refusalOfStatus(403, undefined, "UnrecognizedClientException")).toBe("provider");
    expect(refusalOfStatus(403, "{}", "AccessDeniedException")).toBe("request");
    expect(refusalOfStatus(400, "{}", "UnrecognizedClientException")).toBe("request");
  });

  /** A chat model over a provider's fetch whose breaker opens at the second failure. */
  const guarded = (replies: (() => Response)[], keyIds: readonly string[] = []) => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection(replies);
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "bedrock-test",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 2,
        failureWindow: seconds(600),
        openDuration: seconds(600),
      }),
    );
    const fetchOf = resilientFetch(
      {
        provider: "bedrock-test",
        timeout: seconds(20),
        maxStreamDuration: seconds(60),
        breaker,
        clock,
      },
      connection.fetch,
    );
    let asked = 0;
    const transport = new BedrockTransport({
      baseUrl: BASE_URL,
      region: REGION,
      fetch: fetchOf,
      source: new AwsCredentialSource({
        auth: keyIds.length === 0 ? { kind: "credentials", keys: KEYS } : { kind: "iam" },
        region: REGION,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:2703/v1/credentials" },
        fetch: () => {
          const key = String(keyIds[Math.min(asked, keyIds.length - 1)]);
          asked += 1;
          return Promise.resolve(Response.json(credentialsJson(key, isoIn(clock, 6 * 3600))));
        },
        clock,
      }),
      clock,
    });
    const post = () => transport.post({ model: MODEL, operation: "converse", body: "{}" });
    return { post, sent };
  };

  it.each(["UnrecognizedClientException", "InvalidSignatureException"])(
    "%s counts in the breaker: the second opens it",
    async (type) => {
      const { post, sent } = guarded([() => apiError(403, type)]);

      await expect(post()).rejects.toMatchObject({ type });
      await expect(post()).rejects.toMatchObject({ type });
      await expect(post()).rejects.toBeInstanceOf(ModelCallError);
      expect(sent).toHaveLength(2);
    },
  );

  it("a type told in the body alone counts too", async () => {
    const refusal = () =>
      Response.json({ __type: "com.amazon#UnrecognizedClientException" }, { status: 403 });
    const { post } = guarded([refusal]);

    await expect(post()).rejects.toMatchObject({ type: "UnrecognizedClientException" });
    await expect(post()).rejects.toMatchObject({ type: "UnrecognizedClientException" });
    await expect(post()).rejects.toBeInstanceOf(ModelCallError);
  });

  it("expired keys that are renewed never count; keys still expired after it count once a call", async () => {
    const expired = () => apiError(403, "ExpiredTokenException");
    const good = () => converse([{ text: "ok" }]);
    const renewed = guarded([expired, good, expired, good, expired, good], ["A", "B", "C", "D"]);
    for (let call = 0; call < 3; call += 1) expect((await renewed.post()).status).toBe(200);

    const never = guarded([expired]);
    await expect(never.post()).rejects.toMatchObject({ type: "ExpiredTokenException" });
    expect(never.sent).toHaveLength(2);
    await expect(never.post()).rejects.toMatchObject({ type: "ExpiredTokenException" });
    await expect(never.post()).rejects.toBeInstanceOf(ModelCallError);
    expect(never.sent).toHaveLength(4);
  });

  it("AccessDeniedException never counts", async () => {
    const { post, sent } = guarded([() => apiError(403, "AccessDeniedException")]);

    for (let call = 0; call < 4; call += 1)
      await expect(post()).rejects.toMatchObject({ type: "AccessDeniedException" });
    expect(sent).toHaveLength(4);
  });
});

describe("#1609: an hour of caching", () => {
  const promptCaching = PromptCaching.on({ retention: CacheRetention.OneHour });
  const usage = usageOf({
    inputTokens: 100,
    outputTokens: 200,
    cacheWriteInputTokens: 1000,
    cacheDetails: [
      { ttl: "1h", inputTokens: 600 },
      { ttl: "5m", inputTokens: 400 },
    ],
  });

  it("every checkpoint asks for it", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "x" }])]);

    await chatOn(connection, { promptCaching }).bindTools([tool]).invoke([question]);

    const point = { cachePoint: { type: "default", ttl: "1h" } };
    expect(sent[0]?.body.messages).toEqual([{ role: "user", content: [{ text: "q" }, point] }]);
    expect(sent[0]?.body.toolConfig).toMatchObject({ tools: [{}, point] });
  });

  it("a model that has none is Bedrock's to refuse", async () => {
    const { connection } = fakeConnection([apiError(400, "ValidationException")]);

    await expect(chatOn(connection, { promptCaching }).invoke([question])).rejects.toMatchObject({
      status: 400,
      type: "ValidationException",
    });
  });

  it.each([
    ["whole", () => converse([{ text: "x" }], { usage }), false],
    ["streamed", () => eventStream([START(), ...END("end_turn", usage)]), true],
  ])(
    "a %s answer's writes kept for an hour cost their own price",
    async (_name, reply, streamed) => {
      const chat = chatOn(fakeConnection([reply()]).connection, { promptCaching });
      let answer: AIMessage | undefined;
      if (streamed) for await (const chunk of await chat.stream([question])) answer = chunk;
      else answer = await chat.invoke([question]);
      if (answer === undefined) throw new Error("no answer");
      const priced = { ...PRICE, cacheWrite1hPerMillion: usd(6) };
      const settings = { model: MODEL, modelProvider: "bedrock-test" };

      // 100 × 3 + 200 × 15 + 400 × 3.75 + 600 × 6, per million
      expect(recordUsage("agent", { ...settings, price: priced }, answer).costUsd).toBeCloseTo(
        0.0084,
        10,
      );
      expect(() => recordUsage("agent", { ...settings, price: PRICE }, answer)).toThrow(
        "cacheWrite1hPerMillion",
      );
    },
  );

  it("more hour writes than writes, or a count that is none, is a call that cannot be accounted", async () => {
    for (const inputTokens of [1001, -1])
      await expect(
        chatOn(
          fakeConnection([
            converse([{ text: "x" }], {
              usage: usageOf({
                cacheWriteInputTokens: 1000,
                cacheDetails: [{ ttl: "1h", inputTokens }],
              }),
            }),
          ]).connection,
        ).invoke([question]),
      ).rejects.toThrow("usage.cacheDetails.inputTokens");
  });
});
