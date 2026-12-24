/**
 * #1618 AC1 and AC4: the edges of the Bedrock driver's pieces — the wire's refusals, the reasoning of each
 * family, the capabilities by id, the frames and exceptions, the answers that are no message.
 */
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { blockOfPart } from "../../../src/models/content.js";
import {
  bedrockCapabilitiesOf,
  baseModelOf,
} from "../../../src/models/bedrock/bedrock-capabilities.js";
import { conversationOf } from "../../../src/models/bedrock/bedrock-messages.js";
import {
  BedrockError,
  errorOfException,
  errorOfResponse,
  isExpiredToken,
} from "../../../src/models/bedrock/bedrock-errors.js";
import { messageOfResponse } from "../../../src/models/bedrock/bedrock-response.js";
import { MessageAssembly } from "../../../src/models/bedrock/bedrock-stream.js";
import {
  lacksThinkingToContinue,
  thinkingFieldsOf,
} from "../../../src/models/bedrock/bedrock-thinking.js";
import { toolChoiceOf, wireToolsOf } from "../../../src/models/bedrock/bedrock-tools.js";
import { callUsageOf } from "../../../src/models/bedrock/bedrock-usage.js";
import { eventsOf } from "../../../src/models/bedrock/bedrock-frames.js";
import { EventStreamError } from "../../../src/models/calls/event-stream-guard.js";
import {
  CachedPart,
  CacheRetention,
  Reasoning,
  ReasoningEffort,
} from "../../../src/models/index.js";
import { aiOf, drain, eventStream, exceptionFrame, frame } from "./bedrock.fixture.js";
import { encodeAwsFrame } from "../../cloud/aws-event-stream-encoder.js";

const CLAUDE = "anthropic.claude-sonnet-4-20250514-v1:0";
const budget = (tokens: number) => Reasoning.on({ budget: { tokens } });

describe("#1618 AC4: the capabilities of a model by its id", () => {
  it.each([
    ["us.anthropic.claude-sonnet-4-20250514-v1:0", ["text", "image", "file"], true, true],
    ["eu.anthropic.claude-3-7-sonnet-20250219-v1:0", ["text", "image", "file"], true, true],
    ["global.anthropic.claude-haiku-4-5-20251001-v1:0", ["text", "image", "file"], true, true],
    ["anthropic.claude-3-5-haiku-20241022-v1:0", ["text", "image", "file"], false, true],
    ["anthropic.claude-3-5-sonnet-20241022-v2:0", ["text", "image", "file"], false, true],
    ["anthropic.claude-3-haiku-20240307-v1:0", ["text", "image", "file"], false, false],
    ["amazon.nova-micro-v1:0", ["text"], false, true],
    ["amazon.nova-lite-v1:0", ["text", "image", "file", "video"], false, true],
    ["apac.amazon.nova-pro-v1:0", ["text", "image", "file", "video"], false, true],
    ["amazon.nova-premier-v1:0", ["text", "image", "file", "video"], false, true],
    ["deepseek.r1-v1:0", ["text"], false, false],
    ["meta.llama3-1-8b-instruct-v1:0", ["text"], false, false],
    ["meta.llama3-2-90b-instruct-v1:0", ["text", "image"], false, false],
    ["meta.llama4-scout-17b-instruct-v1:0", ["text", "image"], false, false],
    ["mistral.mistral-large-2407-v1:0", ["text"], false, false],
    ["mistral.pixtral-large-2502-v1:0", ["text", "image"], false, false],
    ["cohere.command-r-plus-v1:0", ["text"], false, false],
  ])("%s: inputs %j, budget %s, caches %s", (model, inputs, thinks, caches) => {
    const capabilities = bedrockCapabilitiesOf(model, undefined);

    expect(capabilities?.inputs).toEqual(inputs);
    expect(capabilities?.parameters).toEqual(["temperature", "max_tokens"]);
    expect(capabilities?.reasoning?.budget).toBe(thinks);
    expect(capabilities?.promptCaching?.supported).toBe(caches);
    expect(capabilities?.model).toBe(model);
  });

  it("caching is five minutes of the system prompt, the tools and the history, where it is; none where it is not", () => {
    expect(bedrockCapabilitiesOf(CLAUDE, undefined)?.promptCaching).toEqual({
      supported: true,
      retentions: [CacheRetention.FiveMinutes],
      cachedParts: [CachedPart.SystemPrompt, CachedPart.Tools, CachedPart.History],
    });
    expect(
      bedrockCapabilitiesOf("meta.llama3-1-8b-instruct-v1:0", undefined)?.promptCaching,
    ).toEqual({
      supported: false,
      retentions: [],
      cachedParts: [],
    });
  });

  it("reasoning: a budget on Claude 3.7 and 4, an effort of three on Nova Premier and Nova 2, none set on DeepSeek, none elsewhere", () => {
    const reasoning = (model: string) => bedrockCapabilitiesOf(model, undefined)?.reasoning;

    expect(reasoning(CLAUDE)).toEqual({
      supported: true,
      efforts: [],
      budget: true,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(reasoning("amazon.nova-2-lite-v1:0")).toEqual({
      supported: true,
      efforts: [ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(reasoning("deepseek.r1-v1:0")).toEqual({
      supported: true,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(reasoning("amazon.nova-pro-v1:0")?.supported).toBe(false);
    expect(reasoning("anthropic.claude-3-5-sonnet-20240620-v1:0")?.supported).toBe(false);
  });

  it("serves a model of no family, an embedding among them, and an ARN only when it is listed", () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:custom-model/abc";

    expect(bedrockCapabilitiesOf("amazon.titan-embed-text-v2:0", undefined)).toBeUndefined();
    expect(bedrockCapabilitiesOf("somebody.model-1", undefined)).toBeUndefined();
    expect(bedrockCapabilitiesOf(arn, undefined)).toBeUndefined();
    expect(bedrockCapabilitiesOf(arn, ["other"])).toBeUndefined();
    expect(bedrockCapabilitiesOf(arn, [arn])).toEqual({
      model: arn,
      inputs: ["text", "image", "file"],
      parameters: ["temperature", "max_tokens"],
    });
    expect(
      bedrockCapabilitiesOf("arn:aws-cn:bedrock:cn-north-1:1:custom-model/a", [
        "arn:aws-cn:bedrock:cn-north-1:1:custom-model/a",
      ]),
    ).toBeDefined();
  });

  it("drops only a cross-region prefix", () => {
    expect(baseModelOf("us.anthropic.claude-x")).toBe("anthropic.claude-x");
    expect(baseModelOf("global.amazon.nova-pro-v1:0")).toBe("amazon.nova-pro-v1:0");
    expect(baseModelOf("amer.meta.llama")).toBe("meta.llama");
    expect(baseModelOf("usa.anthropic.claude-x")).toBe("usa.anthropic.claude-x");
    expect(baseModelOf("anthropic.claude-us.x")).toBe("anthropic.claude-us.x");
  });
});

describe("#1618 AC1: reasoning on the wire, by family", () => {
  it("Claude: a budget on top of maxTokens, no temperature; an effort or a budget with one is refused", () => {
    expect(thinkingFieldsOf(CLAUDE, budget(2048), 1000, true)).toEqual({
      maxTokens: 3048,
      additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 2048 } },
      sampled: false,
    });
    expect(thinkingFieldsOf(CLAUDE, budget(1024), 1, true).maxTokens).toBe(1025);
    // no floor of the driver's own: a small budget goes as asked, for Bedrock to take or refuse
    expect(thinkingFieldsOf(CLAUDE, budget(1), 1000, true).maxTokens).toBe(1001);
    expect(() =>
      thinkingFieldsOf(CLAUDE, Reasoning.on({ effort: ReasoningEffort.Low }), 1000, true),
    ).toThrow(ConfigError.Reasoning);
    expect(() =>
      thinkingFieldsOf(
        CLAUDE,
        Reasoning.on({ effort: ReasoningEffort.Low, budget: { tokens: 2048 } }),
        1000,
        true,
      ),
    ).toThrow(ConfigError.Reasoning);
  });

  it("Claude in the middle of a tool turn another provider began, or with reasoning off: no thinking, sampled", () => {
    expect(thinkingFieldsOf(CLAUDE, budget(2048), 1000, false)).toEqual({
      maxTokens: 1000,
      sampled: true,
    });
    expect(thinkingFieldsOf(CLAUDE, Reasoning.off(), 1000, true)).toEqual({
      maxTokens: 1000,
      sampled: true,
    });
  });

  it.each([
    [ReasoningEffort.Low, "low"],
    [ReasoningEffort.Medium, "medium"],
    [ReasoningEffort.High, "high"],
  ])(
    "Nova: the effort %s is reasoningConfig's %s, with no temperature and the ceiling as it is",
    (effort, wire) => {
      expect(
        thinkingFieldsOf("us.amazon.nova-premier-v1:0", Reasoning.on({ effort }), 1000, true),
      ).toEqual({
        maxTokens: 1000,
        additionalModelRequestFields: {
          reasoningConfig: { type: "enabled", maxReasoningEffort: wire },
        },
        sampled: false,
      });
    },
  );

  it("Nova refuses a budget, an effort it has no word for, and a budget beside one", () => {
    const nova = "amazon.nova-premier-v1:0";

    expect(() => thinkingFieldsOf(nova, budget(2048), 1000, true)).toThrow(/low, medium or high/);
    expect(() =>
      thinkingFieldsOf(nova, Reasoning.on({ effort: ReasoningEffort.Minimal }), 1000, true),
    ).toThrow(/low, medium or high/);
    expect(() =>
      thinkingFieldsOf(
        nova,
        Reasoning.on({ effort: ReasoningEffort.Low, budget: { tokens: 2048 } }),
        1000,
        true,
      ),
    ).toThrow(/low, medium or high/);
  });

  it("DeepSeek-R1 is asked nothing, a model of another family refuses a setting it has no word for", () => {
    expect(thinkingFieldsOf("deepseek.r1-v1:0", budget(2048), 1000, true)).toEqual({
      maxTokens: 1000,
      sampled: true,
    });
    expect(() =>
      thinkingFieldsOf("meta.llama3-1-8b-instruct-v1:0", budget(2048), 1000, true),
    ).toThrow(/meta.llama3-1-8b-instruct-v1:0 on Bedrock takes no reasoning setting/);
    expect(
      thinkingFieldsOf("meta.llama3-1-8b-instruct-v1:0", Reasoning.off(), 1000, true).sampled,
    ).toBe(true);
  });

  it("a tool turn lacks its thinking to continue only when its assistant message does not begin with reasoning", () => {
    const user = (...content: Record<string, unknown>[]) => ({ role: "user" as const, content });
    const assistant = (...content: Record<string, unknown>[]) => ({
      role: "assistant" as const,
      content,
    });
    const result = { toolResult: { toolUseId: "t", content: [{ text: "r" }] } };
    const reasoning = { reasoningContent: { redactedContent: "x" } };

    expect(
      lacksThinkingToContinue([user({ text: "q" }), assistant({ toolUse: {} }), user(result)]),
    ).toBe(true);
    expect(
      lacksThinkingToContinue([
        user({ text: "q" }),
        assistant(reasoning, { toolUse: {} }),
        user(result),
      ]),
    ).toBe(false);
    // not a tool turn: a plain user message last, or no assistant before the results
    expect(
      lacksThinkingToContinue([
        user({ text: "q" }),
        assistant({ text: "a" }),
        user({ text: "q2" }),
      ]),
    ).toBe(false);
    expect(lacksThinkingToContinue([user(result)])).toBe(false);
    expect(lacksThinkingToContinue([user({ text: "q" }), user(result)])).toBe(false);
    expect(lacksThinkingToContinue([])).toBe(false);
  });
});

describe("#1618 AC1: the conversation and the tools, refused where they cannot be sent", () => {
  const converse = (...messages: Parameters<typeof conversationOf>[0]) =>
    conversationOf(messages, "bedrock-test");

  it("a content block the wire has no form for is refused, naming the block", () => {
    expect(() => converse(new HumanMessage({ content: [{ type: "tool_use", id: "x" }] }))).toThrow(
      /cannot send a "tool_use" content block/,
    );
    expect(() => converse(new AIMessage({ content: [{ type: "image_url" }] }))).toThrow(
      /a "image_url" content block of an assistant message/,
    );
  });

  it("a tool call with no id, a file in the system prompt and a message of another kind are refused", () => {
    expect(() =>
      converse(
        new AIMessage({
          content: "",
          tool_calls: [{ name: "n", args: {}, id: "", type: "tool_call" }],
        }),
      ),
    ).toThrow(/a tool call without an id/);
    expect(() =>
      converse(
        new SystemMessage({
          content: [blockOfPart({ kind: "image", mediaType: "image/png", data: "QQ==" })],
        }),
      ),
    ).toThrow(/a file in the system prompt/);
    expect(() => converse({ type: "function", content: "x" } as never)).toThrow(
      /a "function" message/,
    );
  });

  it("an empty text is no block, an empty message no message, and two of one role are one", () => {
    const { system, messages } = converse(
      new SystemMessage(""),
      new HumanMessage(""),
      new HumanMessage("a"),
      new HumanMessage("b"),
      new AIMessage(""),
      new AIMessage("c"),
    );

    expect(system).toEqual([]);
    expect(messages).toEqual([
      { role: "user", content: [{ text: "a" }, { text: "b" }] },
      { role: "assistant", content: [{ text: "c" }] },
    ]);
  });

  it("an assistant's text blocks are one text, its thinking without a signature is dropped, with one it comes first", () => {
    const { messages } = converse(
      new HumanMessage("q"),
      new AIMessage({
        content: [
          { type: "text", text: "he" },
          { type: "thinking", thinking: "unsigned" },
          { type: "thinking", signature: "SIG" },
          { type: "redacted_thinking", data: "UkVE" },
          { type: "redacted_thinking" },
          { type: "text", text: "llo" },
        ],
      }),
    );

    expect(messages[1]).toEqual({
      role: "assistant",
      content: [
        { reasoningContent: { reasoningText: { text: "", signature: "SIG" } } },
        { reasoningContent: { redactedContent: "UkVE" } },
        { text: "hello" },
      ],
    });
  });

  it("a tool result is its text and files, an empty one a placeholder, an error one says so", () => {
    const { messages } = converse(
      new HumanMessage("q"),
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "a", name: "n", args: {}, type: "tool_call" },
          { id: "b", name: "n", args: {}, type: "tool_call" },
        ],
      }),
      new ToolMessage({ content: "", tool_call_id: "a" }),
      new ToolMessage({
        content: [
          { type: "text", text: "bad" },
          blockOfPart({ kind: "image", mediaType: "image/png", data: "QQ==" }),
        ],
        tool_call_id: "b",
        status: "error",
      }),
    );

    expect(messages[2]).toEqual({
      role: "user",
      content: [
        { toolResult: { toolUseId: "a", content: [{ text: "(empty)" }] } },
        {
          toolResult: {
            toolUseId: "b",
            content: [{ text: "bad" }, { image: { format: "png", source: { bytes: "QQ==" } } }],
            status: "error",
          },
        },
      ],
    });
  });

  it("tools are sorted by name, without $schema, with a default schema; the choice maps and 'none' is refused", () => {
    const tools = wireToolsOf([
      {
        type: "function",
        function: {
          name: "b",
          description: "B",
          parameters: { $schema: "x", type: "object", properties: { q: { type: "string" } } },
        },
      },
      { type: "function", function: { name: "a", parameters: undefined as never } },
    ]);

    expect(tools).toEqual([
      {
        toolSpec: {
          name: "a",
          description: "",
          inputSchema: { json: { type: "object", properties: {} } },
        },
      },
      {
        toolSpec: {
          name: "b",
          description: "B",
          inputSchema: { json: { type: "object", properties: { q: { type: "string" } } } },
        },
      },
    ]);
    expect(toolChoiceOf({}, "p")).toBeUndefined();
    expect(toolChoiceOf({ tool_choice: "auto" }, "p")).toBeUndefined();
    expect(toolChoiceOf({ tool_choice: "any" }, "p")).toEqual({ any: {} });
    expect(toolChoiceOf({ tool_choice: "required" }, "p")).toEqual({ any: {} });
    expect(toolChoiceOf({ tool_choice: "lookup" }, "p")).toEqual({ tool: { name: "lookup" } });
    expect(toolChoiceOf({ tool_choice: { type: "function" } }, "p")).toBeUndefined();
    expect(() => toolChoiceOf({ tool_choice: "none" }, "bedrock-test")).toThrow(
      /bedrock-test: Bedrock Converse has no tool choice "none"/,
    );
  });
});

describe("#1618 AC1: an answer that is no message, and its usage", () => {
  const answer = (body: unknown) => () => messageOfResponse(body, "bedrock-test", CLAUDE);
  const message = (content: unknown, extra: object = {}) => ({
    output: { message: { role: "assistant", content } },
    usage: { inputTokens: 1, outputTokens: 1 },
    ...extra,
  });

  it.each([
    ["no body", undefined, /it holds no output message/],
    ["no output", { usage: {} }, /it holds no output message/],
    ["an output with no message", { output: {} }, /it holds no output message/],
    ["no content", message(undefined), /no content/],
    ["a block that is no object", message(["x"]), /a content block is not an object/],
    [
      "a tool call with no id",
      message([{ toolUse: { name: "n", input: {} } }]),
      /a tool call has no id, name or input/,
    ],
    [
      "a tool call with no name",
      message([{ toolUse: { toolUseId: "i", input: {} } }]),
      /a tool call has no id, name or input/,
    ],
    [
      "a tool call whose input is no object",
      message([{ toolUse: { toolUseId: "i", name: "n", input: "x" } }]),
      /a tool call has no id, name or input/,
    ],
  ])("%s is refused as bedrock-test: the response is no message", (_name, body, why) => {
    expect(answer(body)).toThrow(ConfigError.ModelProvider);
    expect(answer(body)).toThrow(
      new RegExp(`^bedrock-test: the response is no message: ${why.source}`),
    );
  });

  it("reads text, tool calls and reasoning; a reasoning block that holds nothing readable is left out", () => {
    const { message: reply } = messageOfResponse(
      message([
        { text: "a" },
        { reasoningContent: { reasoningText: { text: "no signature" } } },
        { reasoningContent: {} },
        { reasoningContent: { reasoningText: { text: 1 } } },
        { text: "b" },
        { image: {} },
      ]),
      "p",
      CLAUDE,
    );

    expect(reply.content).toEqual([
      { type: "thinking", thinking: "no signature" },
      { type: "text", text: "ab" },
    ]);
  });

  it("an answer with thinking and no text is its thinking alone; with neither it is the empty text", () => {
    expect(
      messageOfResponse(message([{ reasoningContent: { redactedContent: "x" } }]), "p", CLAUDE)
        .message.content,
    ).toEqual([{ type: "redacted_thinking", data: "x" }]);
    expect(messageOfResponse(message([]), "p", CLAUDE).message.content).toBe("");
  });

  it("maps each stop reason, and leaves an unknown one as the provider's own words", () => {
    const stop = (stopReason?: string) =>
      messageOfResponse(
        message([{ text: "x" }], stopReason === undefined ? {} : { stopReason }),
        "p",
        CLAUDE,
      ).message.response_metadata;

    expect(stop("end_turn")).toMatchObject({ finish_reason: "stop", stop_reason: "end_turn" });
    expect(stop("stop_sequence")).toMatchObject({ finish_reason: "stop" });
    expect(stop("max_tokens")).toMatchObject({ finish_reason: "length" });
    expect(stop("model_context_window_exceeded")).toMatchObject({ finish_reason: "length" });
    expect(stop("tool_use")).toMatchObject({ finish_reason: "tool_calls" });
    expect(stop("guardrail_intervened")).toMatchObject({ finish_reason: "content_filter" });
    expect(stop("content_filtered")).toMatchObject({ finish_reason: "content_filter" });
    expect(stop("brand_new")).toMatchObject({ stop_reason: "brand_new" });
    expect(stop("brand_new")).not.toHaveProperty("finish_reason");
    expect(stop()).not.toHaveProperty("stop_reason");
  });

  it("counts a usage with its optional cache fields absent or null, and refuses one that is no count, naming the field", () => {
    expect(
      callUsageOf({ inputTokens: 5, outputTokens: 2, cacheReadInputTokens: null }, "p"),
    ).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(() => callUsageOf({ inputTokens: "5", outputTokens: 2 }, "p")).toThrow(
      /usage.inputTokens is not a whole number/,
    );
    expect(() => callUsageOf({ inputTokens: 5 }, "p")).toThrow(
      /usage.outputTokens is not a whole number/,
    );
    expect(() =>
      callUsageOf({ inputTokens: 5, outputTokens: 2, cacheReadInputTokens: -1 }, "p"),
    ).toThrow(/usage.cacheReadInputTokens/);
    expect(() =>
      callUsageOf({ inputTokens: 5, outputTokens: 2, cacheWriteInputTokens: 0.5 }, "p"),
    ).toThrow(/usage.cacheWriteInputTokens/);
    expect(() => callUsageOf([], "p")).toThrow(/the response carries no usage/);
  });
});

describe("#1618 AC1 and AC5: errors and frames", () => {
  it("an exception frame is an error with its type and the payload's message, cut short", () => {
    const error = errorOfException("throttlingException", { message: "slow ".repeat(200) });

    expect(error).toBeInstanceOf(BedrockError);
    expect(error).toMatchObject({ status: 429, type: "throttlingException", name: "BedrockError" });
    // cut at 500 characters, and the space it ends on with it
    expect(error.message).toBe("slow ".repeat(100).trimEnd());
    expect(errorOfException(undefined, undefined)).toMatchObject({
      status: 500,
      type: "internalServerException",
      message: "the call failed",
    });
    expect(errorOfException("x", { message: 5 }).message).toBe("the call failed");
    // a secret the cut goes through is gone whole
    const cut = { message: `${"x".repeat(495)}team-CANARY` };
    expect(errorOfException("x", cut, ["team-CANARY"]).message).toBe(`${"x".repeat(495)}[key]`);
  });

  it("an HTTP error is typed by its header, else by the body's __type, else unknown; its message by the body", async () => {
    const of = (body: unknown, status: number, headers: Record<string, string> = {}) =>
      errorOfResponse(Response.json(body, { status, headers }));

    expect(
      await of({ message: "slow down" }, 429, {
        "x-amzn-errortype": "ThrottlingException:http://x",
      }),
    ).toMatchObject({
      status: 429,
      type: "ThrottlingException",
      message: "slow down",
    });
    expect(
      await of({ Message: "capital" }, 400, { "x-amzn-errortype": "ValidationException" }),
    ).toMatchObject({ message: "capital" });
    expect(
      await of({ __type: "com.amazon#AccessDeniedException", message: "no" }, 403),
    ).toMatchObject({ type: "AccessDeniedException" });
    expect(await of({ __type: "NoHash" }, 500)).toMatchObject({
      type: "NoHash",
      message: "the API answered 500",
    });
    expect(await of({}, 502)).toMatchObject({ type: "UnknownError", status: 502 });
    expect(await errorOfResponse(new Response("<html>", { status: 503 }))).toMatchObject({
      type: "UnknownError",
      message: "the API answered 503",
    });
  });

  it("a refused signature's message never carries the canonical request AWS expected, nor its session token", async () => {
    const token = "IQoJb3JpZ2luX2VjEXAMPLESESSIONTOKEN";
    const message = `The request signature we calculated does not match the signature you provided.\n\nThe Canonical String for this request should have been\n'POST\n/model/x/converse\n\nhost:bedrock-runtime.us-east-1.amazonaws.com\nx-amz-security-token:${token}\n'`;
    const error = await errorOfResponse(
      Response.json(
        { message },
        { status: 403, headers: { "x-amzn-errortype": "InvalidSignatureException" } },
      ),
    );

    expect(error.message).toBe(
      "The request signature we calculated does not match the signature you provided.",
    );
    expect(JSON.stringify(error)).not.toContain(token);
    expect(
      new BedrockError(403, "x", "a The Canonical String for this request should have been b")
        .message,
    ).toBe("a");
  });

  it("only an expired or invalid token is worth renewing the keys for", () => {
    for (const type of [
      "ExpiredTokenException",
      "ExpiredToken",
      "InvalidToken",
      "InvalidTokenException",
      "RequestExpired",
    ])
      expect(isExpiredToken(new BedrockError(403, type, "x")), type).toBe(true);
    for (const type of ["AccessDeniedException", "UnrecognizedClientException", "XExpiredToken"])
      expect(isExpiredToken(new BedrockError(403, type, "x")), type).toBe(false);
  });

  const eventsOfFrames = async (...frames: Uint8Array[]) => {
    const seen: unknown[] = [];
    for await (const event of eventsOf(eventStream(frames))) seen.push(event);
    return seen;
  };

  it("the events of a body are their type and JSON payload, in order", async () => {
    expect(
      await eventsOfFrames(
        frame("messageStart", { role: "assistant" }),
        frame("metadata", { usage: {} }),
      ),
    ).toEqual([
      { type: "messageStart", payload: { role: "assistant" } },
      { type: "metadata", payload: { usage: {} } },
    ]);
  });

  it("an exception frame throws its error; a payload that is no JSON, and a body cut in a frame, are a stream that cannot be read", async () => {
    await expect(
      eventsOfFrames(exceptionFrame("throttlingException", "slow")),
    ).rejects.toMatchObject({ status: 429, message: "slow" });
    await expect(
      eventsOfFrames(encodeAwsFrame({ eventType: "x", payload: "not json" })),
    ).rejects.toThrow(EventStreamError);
    const cut = frame("messageStart", {});
    await expect(drain(eventsOf(eventStream([cut.slice(0, cut.length - 3)])))).rejects.toThrow(
      /ended in the middle of a frame/,
    );
    expect(await eventsOfFrames()).toEqual([]);
    expect([
      ...(await (async () => {
        const seen: unknown[] = [];
        for await (const event of eventsOf(new Response(null))) seen.push(event);
        return seen;
      })()),
    ]).toEqual([]);
  });
});

describe("#1618 AC1 and AC5: the stream assembled", () => {
  const event = (type: string, payload: unknown) => ({ type, payload });

  it("a message's text, reasoning and tool call come in chunks; the usage and stop reason come in the last", () => {
    const assembly = new MessageAssembly("p", CLAUDE, 5);
    const chunks = [
      event("messageStart", { role: "assistant" }),
      event("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: { reasoningContent: { text: "hm" } },
      }),
      event("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: { reasoningContent: { signature: "S" } },
      }),
      event("contentBlockDelta", {
        contentBlockIndex: 1,
        delta: { reasoningContent: { redactedContent: "UkVE" } },
      }),
      event("contentBlockDelta", { contentBlockIndex: 2, delta: { text: "ans" } }),
      event("contentBlockStart", {
        contentBlockIndex: 3,
        start: { toolUse: { toolUseId: "t", name: "n" } },
      }),
      event("contentBlockDelta", {
        contentBlockIndex: 3,
        delta: { toolUse: { input: '{"a":1}' } },
      }),
      event("messageStop", { stopReason: "tool_use" }),
      event("metadata", { usage: { inputTokens: 3, outputTokens: 4, cacheReadInputTokens: 2 } }),
    ].map((one) => assembly.handle(one));

    expect(chunks[0]).toBeUndefined();
    expect(chunks[1]?.message.content).toEqual([{ type: "thinking", thinking: "hm", index: 0 }]);
    expect(chunks[2]?.message.content).toEqual([{ type: "thinking", signature: "S", index: 0 }]);
    expect(chunks[3]?.message.content).toEqual([
      { type: "redacted_thinking", data: "UkVE", index: 1 },
    ]);
    // after thinking the answer is blocks too
    expect(chunks[4]?.message.content).toEqual([{ type: "text", text: "ans", index: 2 }]);
    expect(aiOf(chunks[5])?.tool_call_chunks).toEqual([
      { type: "tool_call_chunk", id: "t", name: "n", args: "", index: 3 },
    ]);
    expect(aiOf(chunks[6])?.tool_call_chunks).toEqual([
      { type: "tool_call_chunk", args: '{"a":1}', index: 3 },
    ]);
    expect(chunks[7]).toBeUndefined();
    expect(aiOf(chunks[8])?.usage_metadata).toMatchObject({ input_tokens: 5, output_tokens: 4 });
    expect(chunks[8]?.message.response_metadata).toMatchObject({
      finish_reason: "tool_calls",
      model_name: CLAUDE,
    });
    expect(assembly.done).toBe(true);
  });

  it("text before any thinking is a plain string", () => {
    const assembly = new MessageAssembly("p", CLAUDE, 0);

    expect(
      assembly.handle(event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "hi" } }))
        ?.message.content,
    ).toBe("hi");
  });

  it("events that say nothing say nothing: other types, no payload, a block with no tool, deltas of no known kind", () => {
    const assembly = new MessageAssembly("p", CLAUDE, 0);

    expect(assembly.handle(event("contentBlockStop", { contentBlockIndex: 0 }))).toBeUndefined();
    expect(assembly.handle(event("messageStart", "x"))).toBeUndefined();
    expect(assembly.handle(event("contentBlockStart", { start: {} }))).toBeUndefined();
    expect(assembly.handle(event("contentBlockStart", {}))).toBeUndefined();
    expect(assembly.handle(event("contentBlockDelta", {}))).toBeUndefined();
    expect(assembly.handle(event("contentBlockDelta", { delta: { nothing: 1 } }))).toBeUndefined();
    expect(
      assembly.handle(event("contentBlockDelta", { delta: { reasoningContent: {} } })),
    ).toBeUndefined();
    expect(assembly.handle(event("contentBlockDelta", { delta: { toolUse: {} } }))).toBeUndefined();
    expect(assembly.done).toBe(false);
  });

  it("what a stream had spent: nothing before its message started, the estimated input and a quarter of the characters after", () => {
    const assembly = new MessageAssembly("p", CLAUDE, 42);
    expect(assembly.spent).toBeUndefined();

    assembly.handle(event("messageStart", {}));
    assembly.handle(event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "12345" } }));
    assembly.handle(
      event("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: "123" } } }),
    );
    assembly.handle(
      event("contentBlockDelta", {
        contentBlockIndex: 2,
        delta: { reasoningContent: { text: "1234" } },
      }),
    );

    expect(assembly.spent).toEqual({
      usage: { inputTokens: 42, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });

  it("metadata before a message started, or with no usage, is a stream that cannot be accounted", () => {
    const early = new MessageAssembly("p", CLAUDE, 0);
    expect(() =>
      early.handle(event("metadata", { usage: { inputTokens: 1, outputTokens: 1 } })),
    ).toThrow(EventStreamError);

    const started = new MessageAssembly("p", CLAUDE, 0);
    started.handle(event("messageStart", {}));
    expect(() => started.handle(event("metadata", {}))).toThrow(ConfigError.ModelProvider);
  });
});
