import {
  AIMessage,
  ChatMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { recordUsage } from "../../../src/finops/usage.js";
import {
  ANTHROPIC_API_URL,
  ANTHROPIC_API_VERSION,
  AnthropicDriver,
} from "../../../src/models/model-drivers.js";
import { driverHandlerOf, isModelDriver } from "../../../src/models/model-driver.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import { CacheRetention, PromptCaching, Reasoning } from "../../../src/models/index.js";
import { LazyChatModel } from "../../../src/models/lazy-chat-model.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { servedModelOf } from "../../../src/run/snapshot-guard.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { secret } from "../../../src/environments/index.js";
import { AnthropicError } from "../../../src/models/anthropic/anthropic-errors.js";
import {
  PRICE,
  MODEL,
  SNAPSHOT,
  apiError,
  chatOn,
  fakeConnection,
  message,
  usageOf,
} from "./anthropic.fixture.js";

const tool = (name: string) => ({
  type: "function" as const,
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

describe("#1517: AnthropicDriver", () => {
  it("is a chat driver of the dialect anthropic, pointed at Anthropic's API by default", () => {
    const driver = AnthropicDriver({ apiKey: secret("ANTHROPIC_API_KEY") });

    expect(isModelDriver(driver)).toBe(true);
    expect(driver.kind).toBe(ModelKind.Chat);
    expect(driver.dialect).toBe("anthropic");
    expect(driver.settings.baseUrl).toBe(ANTHROPIC_API_URL);
    expect(driver.describes).toBe("anthropic https://api.anthropic.com");
    expect(driver.requestFields).toEqual({ anthropicVersion: ANTHROPIC_API_VERSION });
    const { connection } = fakeConnection([]);
    const model = driverHandlerOf(driver).chat?.({
      settings: { model: MODEL, temperature: 0, maxTokens: 10 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection,
    });
    expect(model).toBeInstanceOf(LazyChatModel);
  });

  it("keeps its version and betas as part of its identity", () => {
    const driver = AnthropicDriver({
      apiKey: secret("ANTHROPIC_API_KEY"),
      baseUrl: "https://proxy.test",
      anthropicVersion: "2024-01-01",
      betas: ["b1", "b2"],
      headers: { "x-team": "a" },
    });

    expect(driver.requestFields).toEqual({ anthropicVersion: "2024-01-01", betas: ["b1", "b2"] });
    expect(driver.settings.headers).toEqual({ "x-team": "a" });
    expect(driver.describes).toBe("anthropic https://proxy.test");
  });
});

describe("#1517: the driver's handler loads on its first call", () => {
  it("answers a call and the model list through the one real handler, made when it is first used", async () => {
    const { connection, sent } = fakeConnection([
      message([{ type: "text", text: "lazy" }]),
      Response.json({ data: [{ id: MODEL }] }),
    ]);
    const handler = driverHandlerOf(
      AnthropicDriver({
        apiKey: secret("ANTHROPIC_API_KEY"),
        anthropicVersion: "2024-03-03",
        betas: ["b"],
      }),
    );

    const answer = await handler
      .chat?.({
        settings: { model: MODEL, temperature: 0, maxTokens: 10 },
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection,
      })
      .invoke([new HumanMessage("hi")]);
    const capabilities = await handler.capabilities?.(MODEL, connection);

    expect(answer?.content).toBe("lazy");
    expect(capabilities?.model).toBe(MODEL);
    expect(sent[0]?.headers).toMatchObject({
      "anthropic-version": "2024-03-03",
      "anthropic-beta": "b",
    });
    expect(sent[1]?.url).toContain("/v1/models");
    expect(await handler.capabilities?.("nope", connection)).toBeUndefined();
    expect(sent).toHaveLength(2);
  });
});

describe("#1517 AC1: a call", () => {
  it("posts to /v1/messages with the key, the version and the betas, and answers text with its usage", async () => {
    const { connection, sent } = fakeConnection([message([{ type: "text", text: "hello" }])]);
    const model = chatOn(connection, { betas: ["b1", "b2"], version: "2024-01-01" });

    const answer = await model.invoke([new SystemMessage("rules"), new HumanMessage("hi")]);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.anthropic.test/v1/messages");
    expect(sent[0]?.headers).toMatchObject({
      "x-api-key": "sk-ant-test",
      "anthropic-version": "2024-01-01",
      "anthropic-beta": "b1,b2",
      "content-type": "application/json",
    });
    expect(sent[0]?.body).toMatchObject({ model: MODEL, max_tokens: 2000, temperature: 0.2 });
    expect(sent[0]?.body).not.toHaveProperty("stream");
    expect(answer.content).toBe("hello");
    expect(answer.usage_metadata).toMatchObject({
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
    });
    expect(answer.response_metadata).toMatchObject({
      model_name: SNAPSHOT,
      model: SNAPSHOT,
      finish_reason: "stop",
      stop_reason: "end_turn",
      id: "msg_1",
    });
  });

  it("sends no key header without a key, no beta header without betas, and the connection's own headers", async () => {
    const { connection, sent } = fakeConnection([message([{ type: "text", text: "x" }])]);
    await chatOn({
      ...connection,
      apiKey: undefined,
      baseUrl: "https://x.test/",
      headers: { "x-team": "a" },
    }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).toBe("https://x.test/v1/messages");
    expect(sent[0]?.headers).not.toHaveProperty("x-api-key");
    expect(sent[0]?.headers).not.toHaveProperty("anthropic-beta");
    expect(sent[0]?.headers["x-team"]).toBe("a");
    expect(sent[0]?.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("answers tool calls, bound with the choice and one call at a time", async () => {
    const { connection, sent } = fakeConnection([
      message(
        [
          { type: "tool_use", id: "tu_1", name: "lookup", input: { q: 1 } },
          { type: "text", text: "on it" },
        ],
        { stop_reason: "tool_use" },
      ),
    ]);
    const bound = (
      chatOn(connection) as ReturnType<typeof chatOn> & {
        bindTools: (t: unknown[], o?: object) => ReturnType<typeof chatOn>;
      }
    ).bindTools([tool("lookup")], { parallel_tool_calls: false });

    const answer = (await bound.invoke([new HumanMessage("go")])) as AIMessage;

    expect(answer.tool_calls).toEqual([
      { id: "tu_1", name: "lookup", args: { q: 1 }, type: "tool_call" },
    ]);
    expect(answer.content).toBe("on it");
    expect(answer.response_metadata.finish_reason).toBe("tool_calls");
    expect(sent[0]?.body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
    expect(sent[0]?.body.tools).toHaveLength(1);
  });

  it("a call's options override the binding", async () => {
    const { connection, sent } = fakeConnection([message([{ type: "text", text: "x" }])]);
    const bound = chatOn(connection).bindTools([tool("a")], { tool_choice: "none" });

    await bound.invoke([new HumanMessage("go")], { tool_choice: "a", parallel_tool_calls: false });

    expect(sent[0]?.body.tool_choice).toEqual({
      type: "tool",
      name: "a",
      disable_parallel_tool_use: true,
    });
  });

  it("bills the cache: its tokens counted in the input, priced by the table", async () => {
    const { connection } = fakeConnection([
      message([{ type: "text", text: "ok" }], {
        usage: usageOf({
          input_tokens: 100,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 5000,
          output_tokens: 200,
        }),
      }),
    ]);

    const answer = await chatOn(connection, { promptCaching: PromptCaching.on() }).invoke([
      new HumanMessage("hi"),
    ]);
    const record = recordUsage(
      "agent",
      { model: MODEL, price: PRICE, modelProvider: "anthropic-test" },
      answer,
    );

    expect(record).toMatchObject({
      inputTokens: 6100,
      outputTokens: 200,
      cacheReadTokens: 5000,
      cacheWriteTokens: 1000,
    });
    // 100 x 3 + 5000 x 0.3 + 1000 x 3.75 + 200 x 15, per million
    expect(record.costUsd).toBeCloseTo(
      (100 * 3 + 5000 * 0.3 + 1000 * 3.75 + 200 * 15) / 1_000_000,
      10,
    );
  });

  it("prices a one-hour write by its own price, and refuses to guess one it has none for", async () => {
    const { connection } = fakeConnection([
      message([{ type: "text", text: "ok" }], {
        usage: usageOf({
          input_tokens: 100,
          cache_creation_input_tokens: 1000,
          cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
          output_tokens: 10,
        }),
      }),
    ]);
    const answer = (await chatOn(connection).invoke([new HumanMessage("hi")])) as AIMessage;
    const settings = { model: MODEL, modelProvider: "anthropic-test" };

    const priced = recordUsage("agent", { ...settings, price: PRICE }, answer);
    expect(priced.costUsd).toBeCloseTo((100 * 3 + 400 * 3.75 + 600 * 6 + 10 * 15) / 1_000_000, 10);
    const { cacheWrite1hPerMillion: _unused, ...withoutHour } = PRICE;
    expect(() => recordUsage("agent", { ...settings, price: withoutHour }, answer)).toThrow(
      ConfigError.ModelCost,
    );
  });

  it("an hour's retention asks the API for ttl 1h", async () => {
    const { connection, sent } = fakeConnection([message([{ type: "text", text: "x" }])]);

    await chatOn(connection, {
      promptCaching: PromptCaching.on({ retention: CacheRetention.OneHour }),
    }).invoke([new SystemMessage("rules"), new HumanMessage("hi")]);

    expect(sent[0]?.body.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("reports the model that served it, for the snapshot guard", async () => {
    const { connection } = fakeConnection([message([{ type: "text", text: "x" }])]);

    const answer = await chatOn(connection).invoke([new HumanMessage("hi")]);

    expect(servedModelOf(answer.response_metadata)).toBe(SNAPSHOT);
  });

  it("fails closed on an answer that is no message, or a usage that cannot be counted", async () => {
    const failure = async (reply: Response): Promise<string> => {
      const { connection } = fakeConnection([reply]);
      return await chatOn(connection)
        .invoke([new HumanMessage("hi")])
        .then(
          () => "no error",
          (error: unknown) => `${(error as Error).constructor.name}: ${(error as Error).message}`,
        );
    };
    const text = [{ type: "text", text: "x" }];

    expect(await failure(new Response("not json"))).toContain("its type is not message");
    expect(await failure(Response.json({ type: "message" }))).toContain("names no model");
    expect(await failure(message({} as never))).toContain("no content");
    expect(await failure(message([null] as never))).toContain("a content block is not an object");
    expect(await failure(message([{ type: "tool_use", id: "x" }]))).toContain(
      "a tool call has no id, name or input",
    );
    expect(await failure(message(text, { usage: undefined }))).toContain(
      "the response carries no usage",
    );
    expect(await failure(message(text, { usage: { output_tokens: 1 } }))).toContain(
      "usage.input_tokens",
    );
    expect(await failure(message(text, { usage: usageOf({ output_tokens: -1 }) }))).toContain(
      "usage.output_tokens",
    );
    expect(
      await failure(message(text, { usage: usageOf({ cache_read_input_tokens: 1.5 }) })),
    ).toContain("usage.cache_read_input_tokens");
    expect(
      await failure(message(text, { usage: usageOf({ cache_creation_input_tokens: "1" }) })),
    ).toContain("usage.cache_creation_input_tokens");
    expect(
      await failure(
        message(text, {
          usage: usageOf({
            cache_creation_input_tokens: 5,
            cache_creation: { ephemeral_1h_input_tokens: 6 },
          }),
        }),
      ),
    ).toContain("ephemeral_1h_input_tokens");
  });

  it("takes null cache counts as none", async () => {
    const { connection } = fakeConnection([
      message([{ type: "text", text: "x" }], {
        usage: usageOf({ cache_read_input_tokens: null, cache_creation_input_tokens: null }),
      }),
    ]);

    const answer = await chatOn(connection).invoke([new HumanMessage("hi")]);

    expect(answer.usage_metadata?.input_tokens).toBe(10);
  });

  it("maps the stop reasons the framework knows, and none it does not", async () => {
    const reason = async (stop: unknown): Promise<unknown> => {
      const { connection } = fakeConnection([
        message([{ type: "text", text: "x" }], { stop_reason: stop }),
      ]);
      return (await chatOn(connection).invoke([new HumanMessage("hi")])).response_metadata;
    };

    expect(await reason("max_tokens")).toMatchObject({ finish_reason: "length" });
    expect(await reason("model_context_window_exceeded")).toMatchObject({
      finish_reason: "length",
    });
    expect(await reason("stop_sequence")).toMatchObject({ finish_reason: "stop" });
    expect(await reason("refusal")).toMatchObject({ finish_reason: "content_filter" });
    const unknown = await reason("pause_turn");
    expect(unknown).toMatchObject({ stop_reason: "pause_turn" });
    expect(unknown).not.toHaveProperty("finish_reason");
    const none = (await reason(null)) as Record<string, unknown>;
    expect(none).not.toHaveProperty("stop_reason");
  });
});

describe("#1517 AC3: errors", () => {
  const call = async (reply: Response): Promise<AnthropicError> => {
    const { connection } = fakeConnection([reply]);
    const error: unknown = await chatOn(connection)
      .invoke([new HumanMessage("hi")])
      .catch((thrown: unknown) => thrown);
    return error as AnthropicError;
  };

  it("an HTTP error carries its status and type", async () => {
    const overloaded = await call(apiError(529, "overloaded_error"));
    expect(overloaded).toBeInstanceOf(AnthropicError);
    expect(overloaded).toMatchObject({
      status: 529,
      type: "overloaded_error",
      message: "overloaded_error!",
    });
    expect(await call(apiError(401, "authentication_error"))).toMatchObject({
      status: 401,
      type: "authentication_error",
    });
  });

  it("an error with no body is its status; one with a body of no shape is the server's", async () => {
    expect(await call(new Response("<html>", { status: 502 }))).toMatchObject({
      status: 502,
      type: "api_error",
      message: "the API answered 502",
    });
    expect(await call(Response.json({ error: "text" }, { status: 400 }))).toMatchObject({
      status: 400,
      type: "api_error",
      message: "the call failed",
    });
  });

  it("an input the model cannot take is refused before the call, as every provider refuses it", async () => {
    const { connection, sent } = fakeConnection([message([{ type: "text", text: "x" }])]);
    const error: unknown = await chatOn(connection)
      .invoke([
        new HumanMessage([
          { type: "agboss_part", kind: "audio", mediaType: "audio/mpeg", data: "AAAA" },
        ]),
      ])
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ModelCallError);
    expect(error).toMatchObject({
      code: "model.unsupported-input",
      provider: "anthropic-test",
      model: MODEL,
      kind: "audio",
      mediaType: "audio/mpeg",
    });
    expect(sent).toHaveLength(0);
  });

  it("a project's own bug in a message is no failure of the provider", async () => {
    const { connection } = fakeConnection([message([])]);
    const error: unknown = await chatOn(connection)
      .invoke([
        new ToolMessage({ content: "x", tool_call_id: "t" }),
        new ChatMessage("x", "narrator"),
      ])
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ConfigError.ModelProvider);
  });
});
