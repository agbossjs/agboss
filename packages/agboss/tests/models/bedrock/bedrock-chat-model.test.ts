/**
 * #1618 AC1: `BedrockDriver` — Converse and ConverseStream signed with SigV4 (and the session token),
 * tools, cache checkpoints, thinking signatures, multimodal blocks, and the usage the ledger bills to the token.
 */
import {
  AIMessage,
  type AIMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import type { ConverseBody } from "../../../src/models/bedrock/bedrock-types.js";
import { describe, expect, it } from "vitest";
import { signAwsRequest } from "../../../src/cloud/aws-sigv4.js";
import { recordUsage } from "../../../src/finops/usage.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { blockOfPart } from "../../../src/models/content.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { CachedPart, CacheRetention, PromptCaching, Reasoning } from "../../../src/models/index.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import {
  KEYS,
  MODEL,
  PRICE,
  REGION,
  START,
  END,
  apiError,
  chatOn,
  converse,
  eventStream,
  fakeConnection,
  textFrames,
  toolFrames,
  thinkingFrames,
  usageOf,
} from "./bedrock.fixture.js";

const tool = (name: string) => ({
  type: "function" as const,
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

const text = (value: string) => ({ text: value });

describe("#1618 AC1: a Converse call is signed with SigV4", () => {
  it("posts to /model/{id}/converse with the date, the token and an Authorization the signer reproduces", async () => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection([converse([text("hello")])]);

    const answer = await chatOn(connection, { clock }).invoke([
      new SystemMessage("rules"),
      new HumanMessage("hi"),
    ]);

    expect(answer.content).toBe("hello");
    const request = sent[0];
    expect(request?.url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-20250514-v1%3A0/converse",
    );
    expect(request?.method).toBe("POST");
    expect(request?.headers["x-amz-security-token"]).toBe(KEYS.sessionToken);
    expect(request?.headers["x-amz-date"]).toMatch(/^2026\d{4}T\d{6}Z$/);
    const expected = signAwsRequest(
      {
        method: "POST",
        host: "bedrock-runtime.us-east-1.amazonaws.com",
        path: "/model/us.anthropic.claude-sonnet-4-20250514-v1%3A0/converse",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: request?.bodyText,
        service: "bedrock",
        region: REGION,
        now: clock.now(),
      },
      KEYS,
    );
    expect(request?.headers.authorization).toBe(expected.authorization);
    expect(request?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260105\/us-east-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
  });

  it("encodes an application inference profile's ARN as one path segment and signs it", async () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc";
    const { connection, sent } = fakeConnection([converse([text("ok")])]);

    await chatOn(connection, { model: arn }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Aapplication-inference-profile%2Fabc/converse",
    );
    expect(sent[0]?.headers.authorization).toMatch(/Signature=[0-9a-f]{64}$/);
  });

  it("renews keys the service says are expired, once, and signs the second call with the new ones", async () => {
    const { connection, sent } = fakeConnection([
      apiError(403, "ExpiredTokenException"),
      converse([text("second")]),
    ]);

    const answer = await chatOn(connection).invoke([new HumanMessage("hi")]);

    expect(answer.content).toBe("second");
    expect(sent).toHaveLength(2);
  });

  it("surfaces a refusal as a BedrockError carrying the HTTP status", async () => {
    const { connection } = fakeConnection([apiError(429, "ThrottlingException")]);

    const failure = await chatOn(connection)
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BedrockError);
    expect(failure).toMatchObject({ status: 429, type: "ThrottlingException" });
  });
});

describe("#1618 AC1: the request body", () => {
  it("puts system apart, tools sorted by name with their schemas, and the inference config", async () => {
    const { connection, sent } = fakeConnection([converse([text("x")])]);
    const model = chatOn(connection, { maxTokens: 321 }).bindTools([tool("zeta"), tool("alpha")]);

    await model.invoke([new SystemMessage("rules"), new HumanMessage("hi")]);

    expect(sent[0]?.body).toEqual({
      system: [{ text: "rules" }],
      messages: [{ role: "user", content: [{ text: "hi" }] }],
      inferenceConfig: { maxTokens: 321, temperature: 0.2 },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: "alpha",
              description: "alpha",
              inputSchema: { json: { type: "object", properties: {} } },
            },
          },
          {
            toolSpec: {
              name: "zeta",
              description: "zeta",
              inputSchema: { json: { type: "object", properties: {} } },
            },
          },
        ],
      },
    });
  });

  it("maps a bound tool choice, and refuses the 'none' Converse has no word for", async () => {
    const { connection, sent } = fakeConnection([() => converse([text("x")])]);
    const bound = (choice: string) =>
      chatOn(connection).bindTools([tool("a")], { tool_choice: choice });

    await bound("required").invoke([new HumanMessage("hi")]);
    await bound("a").invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body.toolConfig).toMatchObject({ toolChoice: { any: {} } });
    expect(sent[1]?.body.toolConfig).toMatchObject({ toolChoice: { tool: { name: "a" } } });
    await expect(bound("none").invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
      ConfigError.ModelProvider,
    );
  });

  it("answers a tool turn: the tool's use and result ride as toolUse and toolResult blocks, results first", async () => {
    const { connection, sent } = fakeConnection([converse([text("done")])]);

    await chatOn(connection).invoke([
      new HumanMessage("look it up"),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "tu_1", name: "lookup", args: { q: "x" }, type: "tool_call" }],
      }),
      new ToolMessage({ content: "found", tool_call_id: "tu_1" }),
      new HumanMessage("and then?"),
    ]);

    expect(sent[0]?.body.messages).toEqual([
      { role: "user", content: [{ text: "look it up" }] },
      {
        role: "assistant",
        content: [{ toolUse: { toolUseId: "tu_1", name: "lookup", input: { q: "x" } } }],
      },
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "tu_1", content: [{ text: "found" }] } },
          { text: "and then?" },
        ],
      },
    ]);
  });

  it("sends a guardrail's identifier and version", async () => {
    const { connection, sent } = fakeConnection([converse([text("x")])]);

    await chatOn(connection, {
      guardrail: { guardrailIdentifier: "gr-1", guardrailVersion: "3" },
    }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body.guardrailConfig).toEqual({
      guardrailIdentifier: "gr-1",
      guardrailVersion: "3",
    });
  });
});

describe("#1618 AC1: multimodal input", () => {
  const part = (kind: "image" | "file" | "video", mediaType: string, filename?: string) =>
    blockOfPart({
      kind,
      mediaType,
      data: "QUJD",
      ...(filename === undefined ? {} : { filename }),
    });

  it("writes an image, a document and a video as Converse's blocks, base64 as it is", async () => {
    const { connection, sent } = fakeConnection([converse([text("seen")])]);

    await chatOn(connection).invoke([
      new HumanMessage({
        content: [
          { type: "text", text: "look" },
          part("image", "image/png"),
          part("file", "application/pdf", "Q3 report.pdf"),
          part("video", "video/mp4"),
        ],
      }),
    ]);

    expect(sent[0]?.body.messages).toEqual([
      {
        role: "user",
        content: [
          { text: "look" },
          { image: { format: "png", source: { bytes: "QUJD" } } },
          { document: { format: "pdf", name: "Q3 report", source: { bytes: "QUJD" } } },
          { video: { format: "mp4", source: { bytes: "QUJD" } } },
        ],
      },
    ]);
  });

  it("refuses a part the model cannot take as model.unsupported-input, sending nothing", async () => {
    const { connection, sent } = fakeConnection([converse([text("x")])]);
    const audio = blockOfPart({ kind: "audio", mediaType: "audio/mpeg", data: "QUJD" });

    const failure = await chatOn(connection)
      .invoke([new HumanMessage({ content: [{ type: "text", text: "listen" }, audio] })])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ModelCallError);
    expect(failure).toMatchObject({ code: "model.unsupported-input", kind: "audio" });
    expect(sent).toHaveLength(0);
  });
});

describe("#1618 AC1: cache checkpoints", () => {
  const history = [
    new SystemMessage("rules"),
    new HumanMessage("one"),
    new AIMessage("two"),
    new HumanMessage("three"),
  ];

  it("places four: after the last tool, the system, the assistant before the newest turn, and the newest", async () => {
    const { connection, sent } = fakeConnection([converse([text("x")])]);

    await chatOn(connection, { promptCaching: PromptCaching.on() })
      .bindTools([tool("a"), tool("b")])
      .invoke(history);

    const body = JSON.parse(sent[0]?.bodyText ?? "{}") as ConverseBody;
    const point = { cachePoint: { type: "default" } };
    expect(body.toolConfig?.tools.at(-1)).toEqual(point);
    expect(body.system).toEqual([{ text: "rules" }, point]);
    expect(body.messages).toEqual([
      { role: "user", content: [{ text: "one" }] },
      { role: "assistant", content: [{ text: "two" }, point] },
      { role: "user", content: [{ text: "three" }, point] },
    ]);
    expect(JSON.stringify(body).split('"cachePoint"').length - 1).toBe(4);
  });

  it("places only the parts asked for, none when caching is off", async () => {
    const { connection, sent } = fakeConnection([() => converse([text("x")])]);

    await chatOn(connection, {
      promptCaching: PromptCaching.on({ cachedParts: [CachedPart.SystemPrompt] }),
    }).invoke(history);
    await chatOn(connection).invoke(history);

    expect(JSON.stringify(sent[0]?.body).split('"cachePoint"').length - 1).toBe(1);
    expect(JSON.stringify(sent[1]?.body)).not.toContain("cachePoint");
  });

  it("never marks reasoningContent or an empty text", async () => {
    const { connection, sent } = fakeConnection([converse([text("x")])]);

    await chatOn(connection, {
      promptCaching: PromptCaching.on({ cachedParts: [CachedPart.History] }),
    }).invoke([
      new HumanMessage("one"),
      new AIMessage({
        content: [{ type: "thinking", thinking: "hm", signature: "SIG" }],
        tool_calls: [],
      }),
      new HumanMessage("two"),
    ]);

    expect(sent[0]?.body.messages?.[1]).toMatchObject({
      content: [{ reasoningContent: { reasoningText: { text: "hm", signature: "SIG" } } }],
    });
  });

  it("refuses a retention Converse cannot keep", async () => {
    const { connection } = fakeConnection([converse([text("x")])]);

    await expect(
      chatOn(connection, {
        promptCaching: PromptCaching.on({ retention: CacheRetention.OneHour }),
      }).invoke(history),
    ).rejects.toBeInstanceOf(ConfigError.PromptCaching);
  });
});

describe("#1618 AC1: extended thinking", () => {
  const thinking = Reasoning.on({ budget: { tokens: 2048 } });

  it("asks Claude for a budget on top of maxTokens, with no temperature", async () => {
    const { connection, sent } = fakeConnection([converse([text("x")])]);

    await chatOn(connection, { reasoning: thinking, maxTokens: 1000 }).invoke([
      new HumanMessage("hi"),
    ]);

    expect(sent[0]?.body.inferenceConfig).toEqual({ maxTokens: 3048 });
    expect(sent[0]?.body.additionalModelRequestFields).toEqual({
      thinking: { type: "enabled", budget_tokens: 2048 },
    });
  });

  it("returns the thinking with its signature, and sends both back in the tool turn that follows", async () => {
    const { connection, sent } = fakeConnection([
      converse(
        [
          { reasoningContent: { reasoningText: { text: "let me see", signature: "SIG-1" } } },
          { reasoningContent: { redactedContent: "UkVEQUNURUQ=" } },
          { toolUse: { toolUseId: "tu_1", name: "lookup", input: { q: "x" } } },
        ],
        { stopReason: "tool_use" },
      ),
      converse([text("done")]),
    ]);
    const model = chatOn(connection, { reasoning: thinking });

    const first = (await model.invoke([new HumanMessage("hi")])) as AIMessage;
    await model.invoke([
      new HumanMessage("hi"),
      first,
      new ToolMessage({ content: "found", tool_call_id: "tu_1" }),
    ]);

    expect(first.content).toEqual([
      { type: "thinking", thinking: "let me see", signature: "SIG-1" },
      { type: "redacted_thinking", data: "UkVEQUNURUQ=" },
    ]);
    expect(first.tool_calls).toMatchObject([{ id: "tu_1", name: "lookup", args: { q: "x" } }]);
    expect(sent[1]?.body.messages?.[1]).toEqual({
      role: "assistant",
      content: [
        { reasoningContent: { reasoningText: { text: "let me see", signature: "SIG-1" } } },
        { reasoningContent: { redactedContent: "UkVEQUNURUQ=" } },
        { toolUse: { toolUseId: "tu_1", name: "lookup", input: { q: "x" } } },
      ],
    });
  });

  it("goes without thinking in a tool turn another provider began (no signed block to continue)", async () => {
    const { connection, sent } = fakeConnection([converse([text("done")])]);

    await chatOn(connection, { reasoning: thinking, maxTokens: 1000 }).invoke([
      new HumanMessage("hi"),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "tu_1", name: "lookup", args: {}, type: "tool_call" }],
      }),
      new ToolMessage({ content: "found", tool_call_id: "tu_1" }),
    ]);

    expect(sent[0]?.body.additionalModelRequestFields).toBeUndefined();
    expect(sent[0]?.body.inferenceConfig).toEqual({ maxTokens: 1000, temperature: 0.2 });
  });

  it("sends any budget as asked: the smallest Claude takes is Bedrock's to say, and its refusal is a typed error", async () => {
    const { connection, sent } = fakeConnection([apiError(400, "ValidationException")]);

    const failure = await chatOn(connection, {
      reasoning: Reasoning.on({ budget: { tokens: 100 } }),
    })
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error);

    expect(sent[0]?.body).toMatchObject({
      additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 100 } },
    });
    expect(failure).toBeInstanceOf(BedrockError);
    expect(failure).toMatchObject({ status: 400, type: "ValidationException" });
  });
});

describe("#1618 AC1: usage and cost to the token", () => {
  it("counts input as uncached + cache read + cache write and bills each at its price", async () => {
    const { connection } = fakeConnection([
      converse([text("x")], {
        usage: usageOf({
          inputTokens: 100,
          outputTokens: 200,
          cacheReadInputTokens: 5000,
          cacheWriteInputTokens: 1000,
        }),
      }),
    ]);

    const answer = (await chatOn(connection, { promptCaching: PromptCaching.on() }).invoke([
      new HumanMessage("hi"),
    ])) as AIMessage;
    const record = recordUsage(
      "agent",
      { model: MODEL, price: PRICE, modelProvider: "bedrock-test" },
      answer,
    );

    expect(answer.usage_metadata?.input_token_details).toEqual({
      cache_read: 5000,
      cache_creation: 1000,
    });
    expect(record).toMatchObject({
      inputTokens: 6100,
      outputTokens: 200,
      cacheReadTokens: 5000,
      cacheWriteTokens: 1000,
    });
    // 100 x 3 + 5000 x 0.3 + 1000 x 3.75 + 200 x 15, per million
    expect(record.costUsd).toBeCloseTo((300 + 1500 + 3750 + 3000) / 1_000_000, 10);
  });

  it("names the model asked for in the answer (Converse names no other) and the finish reason", async () => {
    const { connection } = fakeConnection([converse([text("x")], { stopReason: "max_tokens" })]);

    const answer = (await chatOn(connection).invoke([new HumanMessage("hi")])) as AIMessage;

    expect(answer.response_metadata).toMatchObject({
      model_name: MODEL,
      stop_reason: "max_tokens",
      finish_reason: "length",
    });
  });

  it.each([
    ["no usage", undefined],
    ["a fractional count", usageOf({ inputTokens: 1.5 })],
    ["a negative count", usageOf({ outputTokens: -1 })],
  ])("fails a call whose answer carries %s: it cannot be billed", async (_name, usage) => {
    const { connection } = fakeConnection([converse([text("x")], { usage })]);

    await expect(chatOn(connection).invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
      ConfigError.ModelProvider,
    );
  });
});

describe("#1618 AC1: ConverseStream, live", () => {
  it("streams text as its frames come (even one byte at a time) and ends with the usage and the stop reason", async () => {
    const frames = [
      START(),
      ...textFrames("Hel", "lo"),
      ...END("end_turn", usageOf({ inputTokens: 7, outputTokens: 2, cacheReadInputTokens: 3 })),
    ];
    const { connection, sent } = fakeConnection([eventStream(frames, 1)]);
    const pieces: string[] = [];

    const stream = await chatOn(connection).stream([new HumanMessage("hi")]);
    let last: { usage_metadata?: unknown; response_metadata?: unknown } | undefined;
    for await (const chunk of stream) {
      if (typeof chunk.content === "string" && chunk.content !== "") pieces.push(chunk.content);
      last = chunk;
    }

    expect(sent[0]?.url).toMatch(/\/converse-stream$/);
    expect(sent[0]?.headers.accept).toBe("application/vnd.amazon.eventstream");
    expect(pieces).toEqual(["Hel", "lo"]);
    expect(last?.usage_metadata).toMatchObject({ input_tokens: 10, output_tokens: 2 });
    expect(last?.response_metadata).toMatchObject({ finish_reason: "stop", model_name: MODEL });
  });

  it("assembles a tool call from the pieces of its JSON, and thinking with its signature", async () => {
    const frames = [
      START(),
      ...thinkingFrames(0, "hm", "SIG-S"),
      ...toolFrames(1, "tu_9", "lookup", '{"q":', '"x"}'),
      ...END("tool_use"),
    ];
    const { connection } = fakeConnection([eventStream(frames)]);

    const stream = await chatOn(connection, {
      reasoning: Reasoning.on({ budget: { tokens: 2048 } }),
    })
      .bindTools([tool("lookup")])
      .stream([new HumanMessage("hi")]);
    let answer: AIMessageChunk | undefined;
    for await (const chunk of stream) answer = answer === undefined ? chunk : answer.concat(chunk);

    expect(answer?.tool_calls).toMatchObject([{ id: "tu_9", name: "lookup", args: { q: "x" } }]);
    expect(answer?.content).toEqual([
      { type: "thinking", thinking: "hm", signature: "SIG-S", index: 0 },
    ]);
    expect(answer?.response_metadata).toMatchObject({ finish_reason: "tool_calls" });
  });
});
