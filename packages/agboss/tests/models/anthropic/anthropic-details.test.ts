import {
  BaseCallbackHandler,
  AIMessage,
  ChatMessage,
  HumanMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { EventStreamError } from "../../../src/models/calls/event-stream-guard.js";
import { AnthropicError, errorOfObject } from "../../../src/models/anthropic/anthropic-errors.js";
import { AnthropicHandler } from "../../../src/models/anthropic/anthropic-handler.js";
import { anthropicSignalsOf } from "../../../src/models/calls/event-stream.js";
import { statusOfErrorType } from "../../../src/models/model-failure.js";
import { eventsOf } from "../../../src/models/anthropic/anthropic-sse.js";
import { MessageAssembly } from "../../../src/models/anthropic/anthropic-stream.js";
import { ANTHROPIC_DIALECT, messagesForDialect } from "../../../src/models/fallback.js";
import { withBreakpoints } from "../../../src/models/anthropic/anthropic-cache-plan.js";
import { messagesBodyOf, type WireInput } from "../../../src/models/anthropic/anthropic-wire.js";
import { AnthropicDriver } from "../../../src/models/model-drivers.js";
import { secret } from "../../../src/environments/index.js";
import { PromptCaching, Reasoning, ReasoningEffort } from "../../../src/models/index.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { ModelFailure } from "../../../src/models/model-failure.js";
import {
  MODEL,
  START,
  chatOn,
  fakeConnection,
  message,
  stream,
  textEvents,
  usageOf,
} from "./anthropic.fixture.js";

const input = (messages: WireInput["messages"], more: Partial<WireInput> = {}): WireInput => ({
  provider: "anthropic-test",
  model: "m",
  maxTokens: 100,
  temperature: 0,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  messages,
  tools: [],
  binding: {},
  stream: false,
  ...more,
});

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "no error";
};

describe("#1517: what the wire refuses and keeps, block by block", () => {
  it("a content block is text only when it has a text; any other is refused by its type", () => {
    const refuse = (block: object) =>
      refusal(() => messagesBodyOf(input([new HumanMessage([block as never])])));

    expect(refuse({ type: "text", text: 5 })).toContain('a "text" content block');
    expect(refuse({ type: "text" })).toContain('a "text" content block');
    expect(refuse({ type: "video_url", text: "hello" })).toContain('a "video_url" content block');
    expect(refuse({ type: "image_url" })).toContain('a "image_url" content block');
  });

  it("an assistant's text is its text blocks joined; any other block of it is refused", () => {
    const body = messagesBodyOf(
      input([
        new HumanMessage("q"),
        new AIMessage({
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "" },
            { type: "text", text: "b" },
          ],
        }),
      ]),
    );
    const refused = refusal(() =>
      messagesBodyOf(
        input([
          new AIMessage({
            content: [{ type: "agboss_part", kind: "image", mediaType: "image/png", data: "A" }],
          }),
        ]),
      ),
    );

    expect(body.messages[1]?.content).toEqual([{ type: "text", text: "ab" }]);
    expect(refused).toContain('a "agboss_part" content block of an assistant message');
    expect(
      refusal(() =>
        messagesBodyOf(input([new AIMessage({ content: [{ type: "text", text: 1 }] as never })])),
      ),
    ).toContain('a "text" content block of an assistant message');
  });

  it("only a thinking block with a signature, and a redacted one with its data, are kept: whatever else carries those fields is not", () => {
    const content = [
      { type: "text", text: "t", signature: "SIG", data: "D" },
      { type: "thinking", thinking: "x", signature: 5 },
      { type: "redacted_thinking", data: 5 },
    ];

    const body = messagesBodyOf(
      input([new HumanMessage("q"), new AIMessage({ content: content as never })]),
    );

    expect(body.messages[1]?.content).toEqual([{ type: "text", text: "t" }]);
  });

  it("a tool call needs an id: none, and an empty one, are refused", () => {
    const call = (id: string | undefined) =>
      new AIMessage({ content: "", tool_calls: [{ id, name: "a", args: {}, type: "tool_call" }] });

    expect(refusal(() => messagesBodyOf(input([call(undefined)])))).toContain(
      "a tool call without an id",
    );
    expect(refusal(() => messagesBodyOf(input([call("")])))).toContain("a tool call without an id");
    expect(refusal(() => messagesBodyOf(input([call("t")])))).toBe("no error");
  });

  it("an assistant message that has no tool calls at all is a message of text", () => {
    const bare = Object.assign(new AIMessage("hello"), { tool_calls: undefined });

    expect(messagesBodyOf(input([new HumanMessage("q"), bare])).messages[1]?.content).toEqual([
      { type: "text", text: "hello" },
    ]);
  });

  it("a user turn puts its tool results first, whichever order its messages came in", () => {
    const calls = [{ id: "t1", name: "a", args: {}, type: "tool_call" as const }];
    const body = messagesBodyOf(
      input([
        new HumanMessage("go"),
        new AIMessage({ content: "", tool_calls: calls }),
        new HumanMessage("first, a word"),
        new ToolMessage({ content: "r", tool_call_id: "t1" }),
      ]),
    );

    expect(body.messages[2]).toStrictEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "r" },
        { type: "text", text: "first, a word" },
      ],
    });
  });

  it("a message of a kind the API has no turn for is refused, by its type", () => {
    expect(refusal(() => messagesBodyOf(input([new ChatMessage("x", "narrator")])))).toContain(
      'a "generic" message',
    );
  });

  it("sends no system, no tool_choice and no output_config when it has none: the body is as plain as it can be", () => {
    const body = messagesBodyOf(input([new HumanMessage("q")]));

    expect(body).toStrictEqual({
      model: "m",
      max_tokens: 100,
      temperature: 0,
      messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
    });
  });

  it("a tool turn carries the thinking of a thinking request only when its last user turn holds results", () => {
    const calls = [{ id: "t1", name: "a", args: {}, type: "tool_call" as const }];
    const reasoning = Reasoning.on({ budget: { tokens: 2000 } });
    const mixed = messagesBodyOf(
      input(
        [
          new HumanMessage("go"),
          new AIMessage({ content: "", tool_calls: calls }),
          new ToolMessage({ content: "r", tool_call_id: "t1" }),
          new HumanMessage("and a word"),
        ],
        { reasoning },
      ),
    );

    // results then a word: the last user turn holds a result, and the assistant's turn began with no thinking
    expect(mixed).not.toHaveProperty("thinking");
  });
});

describe("#1517: the errors", () => {
  it("is named, truncated and typed", () => {
    const long = new AnthropicError(500, "api_error", "x".repeat(900));

    expect(long.name).toBe("AnthropicError");
    expect(long.message).toHaveLength(500);
  });

  it("reads the status of a type, and 500 for what it does not know — even a name every object has", () => {
    expect(statusOfErrorType("overloaded_error")).toBe(529);
    expect(statusOfErrorType("constructor")).toBe(500);
    expect(statusOfErrorType(undefined)).toBe(500);
    expect(statusOfErrorType(7)).toBe(500);
  });

  it("takes an error object of no shape as the server's: a type and a message that are no texts are not taken", () => {
    const error = errorOfObject({ type: 7, message: 5 });

    expect(error).toMatchObject({ status: 500, type: "api_error", message: "the call failed" });
    expect(errorOfObject({ type: "rate_limit_error", message: "slow" })).toMatchObject({
      status: 429,
      type: "rate_limit_error",
      message: "slow",
    });
    expect(errorOfObject(null)).toMatchObject({ type: "api_error" });
  });
});

describe("#1517: the guard's signals of every event the API defines", () => {
  it("every event of the API says nothing or something; one of another shape is left to its own reader", () => {
    for (const type of ["message_start", "content_block_stop", "message_delta", "ping"])
      expect(anthropicSignalsOf({ type })).toEqual([]);
    expect(anthropicSignalsOf({ type: "message_stop" })).toEqual([{ kind: "end" }]);
    expect(anthropicSignalsOf({ type: "content_block_start" })).toEqual([]);
    expect(anthropicSignalsOf({ type: "content_block_delta" })).toEqual([]);
    expect(anthropicSignalsOf({ type: "error" })).toHaveLength(1);
    expect(anthropicSignalsOf({ type: "unheard_of" })).toBeUndefined();
    expect(anthropicSignalsOf({ type: 5 })).toBeUndefined();
    expect(anthropicSignalsOf({})).toBeUndefined();
    expect(anthropicSignalsOf({ type: "constructor" })).toBeUndefined();
  });

  it("an error event's type is its failure; one with no type text is the server's", () => {
    const failure = (detail: unknown) =>
      (anthropicSignalsOf({ type: "error", error: detail })?.[0] as { failure?: ModelFailure })
        .failure;

    expect(failure({ type: "rate_limit_error" })).toBe("rate-limited");
    expect(failure({ type: "invalid_request_error" })).toBeUndefined();
    expect(failure({ type: 5 })).toBe("server-error");
    expect(failure("text")).toBe("server-error");
  });
});

describe("#1517: the events of a body", () => {
  const bodyOf = (...chunks: Uint8Array[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    );
  const collect = async (response: Response): Promise<unknown[]> => {
    const events: unknown[] = [];
    for await (const event of eventsOf(response)) events.push(event);
    return events;
  };

  it("are the JSON of each data payload, in order; a line that is no JSON, or an event with no data, is none", async () => {
    const text = 'data: {"a":1}\n\ndata: not json\n\nevent: ping\n\ndata: {"b":2}\n\n';

    expect(await collect(bodyOf(new TextEncoder().encode(text)))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("a body with none has none, and one that ends without its blank line gives its last event", async () => {
    expect(await collect(new Response(null))).toEqual([]);
    expect(await collect(bodyOf(new TextEncoder().encode('data: {"a":1}')))).toEqual([{ a: 1 }]);
  });

  it("a character cut between two chunks is whole", async () => {
    const bytes = new TextEncoder().encode('data: {"t":"€"}\n\n');
    const cut = bytes.indexOf(0xe2) + 1;

    expect(await collect(bodyOf(bytes.slice(0, cut), bytes.slice(cut)))).toEqual([{ t: "€" }]);
  });
});

describe("#1517: a message assembled from its events", () => {
  const assembly = () => new MessageAssembly("anthropic-test");
  const started = (a: MessageAssembly) => a.handle(START());

  it("takes no event that is not an object, and no event it does not know", () => {
    const a = assembly();

    expect(a.handle(null)).toBeUndefined();
    expect(a.handle("text")).toBeUndefined();
    expect(a.handle({ type: "ping" })).toBeUndefined();
    expect(a.handle({})).toBeUndefined();
  });

  it("says which provider and what when a stream is wrong", () => {
    const a = assembly();

    expect(() => a.handle({ type: "message_start", message: "x" })).toThrow(EventStreamError);
    expect(() => a.handle({ type: "message_start", message: "x" })).toThrow("holds no message");
    expect(() => a.handle({ type: "message_stop" })).toThrow("ended without a message_start");
    expect(() =>
      a.handle({
        type: "message_start",
        message: { usage: { input_tokens: -1, output_tokens: 1 } },
      }),
    ).toThrow("anthropic-test: the response's usage.input_tokens");
    const nameless = assembly();
    nameless.handle({
      type: "message_start",
      message: { usage: { input_tokens: 1, output_tokens: 1 } },
    });
    expect(() => nameless.handle({ type: "message_stop" })).toThrow(
      "anthropic-test: the stream's message names no model",
    );
  });

  it("a block with no index is the block 0; blocks that are none or are not what they say are none", () => {
    const a = assembly();
    started(a);

    const chunk = a.handle({
      type: "content_block_delta",
      delta: { type: "thinking_delta", thinking: "t" },
    });
    expect(chunk?.message.content).toEqual([{ type: "thinking", thinking: "t", index: 0 }]);
    expect(a.handle({ type: "content_block_start", content_block: null })).toBeUndefined();
    expect(
      a.handle({
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking" },
      }),
    ).toBeUndefined();
    expect(
      a.handle({
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", data: "D" },
      }),
    ).toBeUndefined();
    expect(a.handle({ type: "content_block_delta", index: 0, delta: null })).toBeUndefined();
    expect(a.handle({ type: "content_block_delta", index: 0, delta: {} })).toBeUndefined();
    expect(
      a.handle({
        type: "content_block_delta",
        index: 0,
        delta: { type: "constructor", constructor: "x" },
      }),
    ).toBeUndefined();
    expect(a.handle({ type: "message_delta" })).toBeUndefined();
  });

  it("a message with thinking answers in blocks from the thinking on: a thinking block alone starts that", () => {
    const a = assembly();
    started(a);
    a.handle({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    });

    const text = a.handle({
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "hi" },
    });

    expect(text?.message.content).toEqual([{ type: "text", text: "hi", index: 1 }]);
    const plain = assembly();
    started(plain);
    expect(
      plain.handle({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "hi" },
      })?.message.content,
    ).toBe("hi");
  });

  it("a tool call's name and id are kept, its pieces are the JSON that follows", () => {
    const a = assembly();
    started(a);

    const call = a.handle({
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "tu", name: "lookup" },
    });

    expect(call?.message).toMatchObject({
      tool_call_chunks: [{ id: "tu", name: "lookup", args: "", index: 2 }],
    });
  });
});

describe("#1517: the chat model, call by call", () => {
  it("is Anthropic's, with the parameters of its call for the trace", () => {
    const model = chatOn(fakeConnection([]).connection);

    expect(model._llmType()).toBe("anthropic");
    expect(model.getLsParams({})).toMatchObject({
      ls_provider: "anthropic-test",
      ls_model_name: MODEL,
      ls_temperature: 0.2,
      ls_max_tokens: 2000,
    });
    const reasoningModel = chatOn(fakeConnection([]).connection, {
      reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
    });
    expect(reasoningModel.getLsParams({}).ls_temperature).toBeUndefined();
  });

  it("carries the usage reported by a malformed 200 response as partial spend", async () => {
    const { connection } = fakeConnection([
      Response.json({
        type: "error",
        usage: usageOf({
          input_tokens: 13,
          output_tokens: 7,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 10,
          cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 6 },
        }),
      }),
    ]);

    const failure = await chatOn(connection)
      ._generate([new HumanMessage("hi")], {})
      .catch((error: unknown) => error);

    expect(partialSpendOf(failure)).toEqual({
      usage: { inputTokens: 27, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 10 },
      cacheWrite1hTokens: 6,
    });
  });

  it("posts, and gives the caller's own signal to the fetch", async () => {
    const { connection, sent } = fakeConnection([
      message([{ type: "text", text: "x" }]),
      message([{ type: "text", text: "x" }]),
    ]);
    const controller = new AbortController();

    await chatOn(connection).invoke([new HumanMessage("hi")], { signal: controller.signal });
    await chatOn(connection)._generate([new HumanMessage("hi")], {});

    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.signal?.aborted).toBe(false);
    controller.abort();
    expect(sent[0]?.signal?.aborted).toBe(true);
    expect(sent[1]?.signal).toBeUndefined();
  });

  it("tells the run the text of an answer that is not streamed, and nothing for an answer that has none", async () => {
    class Tokens extends BaseCallbackHandler {
      name = "tokens";
      readonly heard: string[] = [];
      override handleLLMNewToken(token: string): void {
        this.heard.push(token);
      }
    }
    const tokens = new Tokens();
    const { connection } = fakeConnection([
      message([{ type: "text", text: "hello" }]),
      message([{ type: "tool_use", id: "t", name: "a", input: {} }]),
    ]);

    await chatOn(connection).invoke([new HumanMessage("hi")], { callbacks: [tokens] });
    await chatOn(connection).invoke([new HumanMessage("hi")], { callbacks: [tokens] });

    expect(tokens.heard).toEqual(["hello"]);
  });

  it("works without a run to tell: a call made by hand", async () => {
    const { connection } = fakeConnection([
      message([{ type: "text", text: "hello" }]),
      stream([
        START(),
        ...textEvents("a"),
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]),
    ]);
    const model = chatOn(connection);

    const whole = await model._generate([new HumanMessage("hi")], {}, undefined);
    const chunks: unknown[] = [];
    for await (const chunk of model._streamResponseChunks([new HumanMessage("hi")], {}, undefined))
      chunks.push(chunk);

    expect(whole.generations[0]?.text).toBe("hello");
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("tells the run each streamed text with its chunk, and says what is missing when a stream stops short", async () => {
    const heard: { token: string; chunk: unknown }[] = [];
    class Chunks extends BaseCallbackHandler {
      name = "chunks";
      readonly lc_prefer_streaming = true;
      override handleLLMNewToken(
        token: string,
        _idx: unknown,
        _run: unknown,
        _parent: unknown,
        _tags: unknown,
        fields?: { chunk?: unknown },
      ): void {
        heard.push({ token, chunk: fields?.chunk });
      }
    }
    const { connection } = fakeConnection([stream([START(), ...textEvents("a")])]);

    const error: unknown = await chatOn(connection)
      .invoke([new HumanMessage("hi")], { callbacks: [new Chunks()] })
      .catch((thrown: unknown) => thrown);

    expect(heard).toHaveLength(1);
    expect(heard[0]?.token).toBe("a");
    expect(heard[0]?.chunk).toBeDefined();
    expect(error).toBeInstanceOf(EventStreamError);
    expect((error as Error).message).toBe("the stream ended before it was complete");
  });

  it("a failure that is no object reaches the caller as it is, never wrapped", async () => {
    const { connection } = fakeConnection([]);
    const model = chatOn({
      ...connection,
      fetch: () =>
        ({
          then: (_: unknown, onRejected: (error: unknown) => void) => {
            onRejected("boom");
          },
        }) as never,
    });
    const error: unknown = await model
      .invoke([new HumanMessage("hi")], {
        callbacks: [
          new (class extends BaseCallbackHandler {
            name = "p";
            readonly lc_prefer_streaming = true;
          })(),
        ],
      })
      .catch((thrown: unknown) => thrown);

    expect(error).toBe("boom");
  });

  it("is made by its handler with the driver's version and betas", async () => {
    const { connection, sent } = fakeConnection([message([{ type: "text", text: "x" }])]);
    const handler = new AnthropicHandler({ anthropicVersion: "2024-02-02", betas: ["beta-x"] });

    await handler
      .chat({
        settings: { model: MODEL, temperature: 0, maxTokens: 10 },
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection,
      })
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.headers).toMatchObject({
      "anthropic-version": "2024-02-02",
      "anthropic-beta": "beta-x",
    });
    expect(sent[0]?.body).toMatchObject({ model: MODEL, max_tokens: 10 });
  });

  it("the driver's dialect is the one the conversation is stripped for", () => {
    expect(AnthropicDriver({ apiKey: secret("K") }).dialect).toBe(ANTHROPIC_DIALECT);
    expect(ANTHROPIC_DIALECT).toBe("anthropic");
  });
});

describe("#1517: the strip, message by message", () => {
  const thinking = { type: "thinking", thinking: "t", signature: "s" };

  it("leaves a message that is not the assistant's as it is, thinking in its content or not", () => {
    const human = new HumanMessage({ content: [thinking] as never });

    expect(messagesForDialect([human], "openai-compatible")[0]).toBe(human);
  });

  it("keeps the tool calls of a message that has none to keep, and leaves out the fields it does not have", () => {
    const bare = Object.assign(
      new AIMessage({ content: [thinking, { type: "text", text: "a" }] as never }),
      { tool_calls: undefined },
    );

    const [stripped] = messagesForDialect([bare], undefined) as AIMessage[];

    expect(stripped?.tool_calls).toEqual([]);
    expect(stripped?.content).toEqual([{ type: "text", text: "a" }]);
    expect(stripped?.usage_metadata).toBeUndefined();
    expect(stripped?.id).toBeUndefined();
  });
});

describe("#1517: the first two parts of a request", () => {
  it("a file that is no image is no image block, even of an image's type; a PDF with no name has no title", () => {
    const parts = (part: object) =>
      refusal(() => messagesBodyOf(input([new HumanMessage([{ type: "agboss_part", ...part }])])));

    expect(parts({ kind: "file", mediaType: "image/png", data: "A" })).toContain("is not taken");
    expect(
      messagesBodyOf(
        input([
          new HumanMessage([
            { type: "agboss_part", kind: "file", mediaType: "application/pdf", data: "A" },
          ]),
        ]),
      ).messages[0]?.content[0],
    ).toStrictEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "A" },
    });
  });
});

describe("#1517: tools and cache markers, edge by edge", () => {
  it("a tool with no description has none, and one with no parameters takes none", () => {
    const bare = { type: "function" as const, function: { name: "x" } };

    const body = messagesBodyOf(input([new HumanMessage("q")], { tools: [bare as never] }));

    expect(body.tools).toStrictEqual([
      { name: "x", description: "", input_schema: { type: "object", properties: {} } },
    ]);
  });

  it("a day's retention is refused, saying what the API keeps", () => {
    const caching = PromptCaching.on({ retention: "24h" as never });

    expect(
      refusal(() => messagesBodyOf(input([new HumanMessage("q")], { promptCaching: caching }))),
    ).toBe("the Anthropic API caches for 5m or 1h, not 24h");
  });

  it("marks the penultimate assistant turn and the newest when the newest is an assistant's too, and never a block that carries none", () => {
    const calls = [{ id: "t1", name: "a", args: {}, type: "tool_call" as const }];
    const body = messagesBodyOf(
      input(
        [
          new HumanMessage("q"),
          new AIMessage({ content: "first", tool_calls: calls }),
          new ToolMessage({ content: "r", tool_call_id: "t1" }),
          new AIMessage({
            content: [
              { type: "text", text: "last" },
              { type: "redacted_thinking", data: "D" },
            ] as never,
          }),
        ],
        { promptCaching: PromptCaching.on() },
      ),
    );

    const marked = body.messages.map((turn) =>
      turn.content.map((block) => block.cache_control !== undefined),
    );
    expect(marked).toEqual([[false], [false, true], [false], [false, true]]);
  });
});

describe("#1517: what the planner and the stream refuse, last edges", () => {
  it("never marks a redacted thinking block, nor a thinking one, wherever it stands", () => {
    const body = withBreakpoints(
      {
        model: "m",
        max_tokens: 1,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "x" },
              { type: "redacted_thinking", data: "D" },
            ],
          },
          { role: "user", content: [{ type: "text", text: "y" }] },
        ],
      },
      PromptCaching.on(),
    );

    expect(body.messages[0]?.content).toEqual([
      { type: "text", text: "x", cache_control: { type: "ephemeral" } },
      { type: "redacted_thinking", data: "D" },
    ]);
  });

  it("an assistant's block is text only when its type says so, whatever else it holds", () => {
    const refused = refusal(() =>
      messagesBodyOf(
        input([new AIMessage({ content: [{ type: "video_url", text: "hello" }] as never })]),
      ),
    );

    expect(refused).toContain('a "video_url" content block of an assistant message');
  });

  it("every error type means its status; the server's own api_error and a name it does not know mean 500", () => {
    const statuses = Object.fromEntries(
      [
        "invalid_request_error",
        "authentication_error",
        "billing_error",
        "permission_error",
        "not_found_error",
        "request_too_large",
        "rate_limit_error",
        "api_error",
        "timeout_error",
        "overloaded_error",
        "other",
      ].map((type) => [type, statusOfErrorType(type)]),
    );

    expect(statuses).toEqual({
      invalid_request_error: 400,
      authentication_error: 401,
      billing_error: 402,
      permission_error: 403,
      not_found_error: 404,
      request_too_large: 413,
      rate_limit_error: 429,
      api_error: 500,
      timeout_error: 504,
      overloaded_error: 529,
      other: 500,
    });
  });

  it("a message that names no model, or names one that is no text, is no message", () => {
    const failed = (model: unknown) => {
      const a = new MessageAssembly("anthropic-test");
      a.handle({
        type: "message_start",
        message: { model, usage: { input_tokens: 1, output_tokens: 1 } },
      });
      return refusal(() => a.handle({ type: "message_stop" }));
    };

    expect(failed("")).toContain("names no model");
    expect(failed(5)).toContain("names no model");
    expect(failed(undefined)).toContain("names no model");
    expect(failed("m")).toBe("no error");
  });
});
