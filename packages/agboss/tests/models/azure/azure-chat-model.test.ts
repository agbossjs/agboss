/**
 * #1618 AC2: `AzureOpenAIDriver` — the `deployments`, `v1` and `foundry` endpoints with an api key or a
 * rotating Entra ID token; chat, tools, reasoning models, prompt caching and server-sent events with no
 * OpenAI or Azure SDK.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  AIMessage,
  type AIMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { EntraTokenSource } from "../../../src/cloud/azure-entra-auth.js";
import { recordUsage } from "../../../src/finops/usage.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { blockOfPart } from "../../../src/models/content.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { AzureError } from "../../../src/models/azure/azure-errors.js";
import {
  CacheRetention,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../../src/models/index.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { milliseconds } from "../time.js";
import { newClock, on, routed } from "../../cloud/cloud.fixture.js";
import {
  FILTER_CHUNK,
  MODEL,
  PRICE,
  SERVED,
  apiError,
  chatOn,
  completion,
  delta,
  fakeConnection,
  finish,
  stream,
  toolDelta,
  usageChunk,
  usageOf,
  drain,
} from "./azure.fixture.js";

const tool = (name: string) => ({
  type: "function" as const,
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

describe("#1618 AC2: the three endpoints", () => {
  it("deployments (default): POST /openai/deployments/{deployment}/chat/completions?api-version=…, no model in the body, the key as api-key", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hello" })]);

    const answer = await chatOn(connection, { deployment: "corp-gpt41" }).invoke([
      new SystemMessage("rules"),
      new HumanMessage("hi"),
    ]);

    expect(answer.content).toBe("hello");
    expect(sent[0]?.url).toBe(
      "https://res.openai.azure.com/openai/deployments/corp-gpt41/chat/completions?api-version=2025-04-01-preview",
    );
    expect(sent[0]?.headers["api-key"]).toBe("azure-test-key");
    expect(sent[0]?.headers.authorization).toBeUndefined();
    expect(sent[0]?.body).toEqual({
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: "hi" },
      ],
      max_completion_tokens: 2000,
      temperature: 0.2,
    });
  });

  it("v1: POST /openai/v1/chat/completions with no api-version and the deployment as the body's model", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);

    await chatOn(connection, { mode: "v1", deployment: "corp-gpt41" }).invoke([
      new HumanMessage("hi"),
    ]);

    expect(sent[0]?.url).toBe("https://res.openai.azure.com/openai/v1/chat/completions");
    expect(sent[0]?.body.model).toBe("corp-gpt41");
  });

  it("foundry: POST /models/chat/completions?api-version=… with the model in the body", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);

    await chatOn(connection, {
      mode: "foundry",
      apiVersion: "2024-05-01-preview",
      model: "Phi-4",
    }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).toBe(
      "https://res.openai.azure.com/models/chat/completions?api-version=2024-05-01-preview",
    );
    expect(sent[0]?.body.model).toBe("Phi-4");
  });

  it.each(["../admin", "a/b", "a?b=c", "a b", ""])(
    "refuses the deployment %j: it is not one path segment, and nothing is sent",
    async (deployment) => {
      const { connection, sent } = fakeConnection([completion({ content: "x" })]);

      await expect(
        chatOn(connection, { deployment }).invoke([new HumanMessage("hi")]),
      ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
      expect(sent).toHaveLength(0);
    },
  );

  it("a trailing slash of the endpoint is no double slash", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);
    const model = chatOn(connection);

    await model.invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).not.toContain("//openai");
  });
});

describe("#1618 AC2: tools", () => {
  it("sends tools sorted by name with their schemas, the choice and parallel_tool_calls", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);

    await chatOn(connection)
      .bindTools([tool("zeta"), tool("alpha")], {
        tool_choice: "alpha",
        parallel_tool_calls: false,
      })
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "alpha",
          description: "alpha",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "zeta",
          description: "zeta",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
    expect(sent[0]?.body.tool_choice).toEqual({ type: "function", function: { name: "alpha" } });
    expect(sent[0]?.body.parallel_tool_calls).toBe(false);
  });

  it("answers a tool call and carries a tool turn: calls with JSON arguments, results as role tool", async () => {
    const { connection, sent } = fakeConnection([
      completion(
        {
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "lookup", arguments: '{"q":"x"}' },
            },
          ],
        },
        {},
        "tool_calls",
      ),
      completion({ content: "done" }),
    ]);
    const model = chatOn(connection).bindTools([tool("lookup")]);

    const first = (await model.invoke([new HumanMessage("hi")])) as AIMessage;
    await model.invoke([
      new HumanMessage("hi"),
      first,
      new ToolMessage({ content: "found", tool_call_id: "call_1" }),
    ]);

    expect(first.tool_calls).toMatchObject([{ id: "call_1", name: "lookup", args: { q: "x" } }]);
    expect(first.response_metadata).toMatchObject({ finish_reason: "tool_calls" });
    expect(sent[1]?.body.messages).toEqual([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "found" },
    ]);
  });

  it("refuses a tool call whose arguments are no JSON object: it is no completion", async () => {
    const { connection } = fakeConnection([
      completion({
        content: null,
        tool_calls: [{ id: "c", type: "function", function: { name: "n", arguments: "{oops" } }],
      }),
    ]);

    await expect(chatOn(connection).invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
      ConfigError.ModelProvider,
    );
  });

  it("writes an image and a PDF as the wire has them, and refuses an input it cannot take", async () => {
    const { connection, sent } = fakeConnection([() => completion({ content: "seen" })]);
    const image = blockOfPart({ kind: "image", mediaType: "image/png", data: "QUJD" });
    const pdf = blockOfPart({
      kind: "file",
      mediaType: "application/pdf",
      data: "QUJD",
      filename: "a.pdf",
    });
    const sound = blockOfPart({ kind: "audio", mediaType: "audio/xyz", data: "QUJD" });

    await chatOn(connection).invoke([
      new HumanMessage({ content: [{ type: "text", text: "look" }, image, pdf] }),
    ]);
    const failure = await chatOn(connection)
      .invoke([new HumanMessage({ content: [sound] })])
      .catch((error: unknown) => error);

    expect(sent[0]?.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
          {
            type: "file",
            file: { filename: "a.pdf", file_data: "data:application/pdf;base64,QUJD" },
          },
        ],
      },
    ]);
    expect(failure).toBeInstanceOf(ModelCallError);
    expect(failure).toMatchObject({ code: "model.unsupported-input", kind: "audio" });
    expect(sent).toHaveLength(1);
  });
});

describe("#1618 AC2: reasoning models and prompt caching", () => {
  it("o4-mini: max_completion_tokens and reasoning_effort, no temperature, no max_tokens", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);

    await chatOn(connection, {
      model: "o4-mini",
      deployment: "corp-o4",
      reasoning: Reasoning.on({ effort: ReasoningEffort.Medium }),
      maxTokens: 5000,
    }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).toContain("/deployments/corp-o4/");
    expect(sent[0]?.body).toEqual({
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 5000,
      reasoning_effort: "medium",
    });
  });

  it("caching sends its key and a day's retention; off sends neither", async () => {
    const { connection, sent } = fakeConnection([() => completion({ content: "x" })]);

    await chatOn(connection, {
      promptCaching: PromptCaching.on({ key: "tenant-7", retention: CacheRetention.OneDay }),
    }).invoke([new HumanMessage("hi")]);
    await chatOn(connection, { promptCaching: PromptCaching.on({ key: "k" }) }).invoke([
      new HumanMessage("hi"),
    ]);
    await chatOn(connection).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body).toMatchObject({
      prompt_cache_key: "tenant-7",
      prompt_cache_retention: "24h",
    });
    expect(sent[1]?.body.prompt_cache_key).toBe("k");
    expect(sent[1]?.body.prompt_cache_retention).toBeUndefined();
    expect(sent[2]?.body.prompt_cache_key).toBeUndefined();
  });

  it("records the exact cached tokens and reasoning tokens, billed to the token", async () => {
    const { connection } = fakeConnection([
      completion(
        { content: "x" },
        {
          usage: usageOf({
            prompt_tokens: 6100,
            completion_tokens: 200,
            prompt_tokens_details: { cached_tokens: 5000 },
            completion_tokens_details: { reasoning_tokens: 120 },
          }),
        },
      ),
    ]);

    const answer = (await chatOn(connection).invoke([new HumanMessage("hi")])) as AIMessage;
    const record = recordUsage(
      "agent",
      { model: MODEL, price: PRICE, modelProvider: "azure-test" },
      answer,
    );

    expect(record).toMatchObject({ inputTokens: 6100, outputTokens: 200, cacheReadTokens: 5000 });
    // 1100 x 2 + 5000 x 0.5 + 200 x 8, per million
    expect(record.costUsd).toBeCloseTo((2200 + 2500 + 1600) / 1_000_000, 10);
    expect(answer.usage_metadata?.output_token_details).toEqual({ reasoning: 120 });
  });

  it.each([
    ["no usage", undefined],
    [
      "more cached tokens than input",
      usageOf({ prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 9 } }),
    ],
    ["a fractional count", usageOf({ completion_tokens: 0.5 })],
  ])("fails a call whose answer carries %s: it cannot be billed", async (_name, usage) => {
    const { connection } = fakeConnection([completion({ content: "x" }, { usage })]);

    await expect(chatOn(connection).invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
      ConfigError.ModelProvider,
    );
  });

  it("names the model Azure served and the content_filter finish reason", async () => {
    const { connection } = fakeConnection([completion({ content: "" }, {}, "content_filter")]);

    const answer = (await chatOn(connection).invoke([new HumanMessage("hi")])) as AIMessage;

    expect(answer.response_metadata).toMatchObject({
      model_name: SERVED,
      finish_reason: "content_filter",
    });
  });
});

describe("#1618 AC2: server-sent events", () => {
  it("skips Azure's first, choice-less prompt-filter chunk, streams the text and ends with the usage after the finish", async () => {
    const { connection, sent } = fakeConnection([
      stream([
        FILTER_CHUNK,
        delta("Hel"),
        delta("lo"),
        finish(),
        usageChunk(
          usageOf({
            prompt_tokens: 40,
            completion_tokens: 3,
            prompt_tokens_details: { cached_tokens: 30 },
          }),
        ),
      ]),
    ]);
    const pieces: string[] = [];
    let last: AIMessageChunk | undefined;

    for await (const chunk of await chatOn(connection).stream([new HumanMessage("hi")])) {
      if (typeof chunk.content === "string" && chunk.content !== "") pieces.push(chunk.content);
      last = chunk;
    }

    expect(sent[0]?.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(pieces).toEqual(["Hel", "lo"]);
    expect(last?.usage_metadata).toMatchObject({
      input_tokens: 40,
      output_tokens: 3,
      input_token_details: { cache_read: 30 },
    });
    expect(last?.response_metadata).toMatchObject({ model_name: SERVED, finish_reason: "stop" });
  });

  it("assembles a tool call from the pieces of its arguments", async () => {
    const { connection } = fakeConnection([
      stream([
        FILTER_CHUNK,
        toolDelta(0, {
          id: "call_9",
          type: "function",
          function: { name: "lookup", arguments: "" },
        }),
        toolDelta(0, { function: { arguments: '{"q":' } }),
        toolDelta(0, { function: { arguments: '"x"}' } }),
        finish("tool_calls"),
        usageChunk(),
      ]),
    ]);
    let answer: AIMessageChunk | undefined;

    for await (const chunk of await chatOn(connection)
      .bindTools([tool("lookup")])
      .stream([new HumanMessage("hi")]))
      answer = answer === undefined ? chunk : answer.concat(chunk);

    expect(answer?.tool_calls).toMatchObject([{ id: "call_9", name: "lookup", args: { q: "x" } }]);
    expect(answer?.response_metadata).toMatchObject({ finish_reason: "tool_calls" });
  });

  it("a stream that ends before its usage is an incomplete call, charged what it had (#1399)", async () => {
    const { connection } = fakeConnection([stream([FILTER_CHUNK, delta("abcdefgh"), finish()])]);

    const failure = await (async () => {
      try {
        await drain(await chatOn(connection).stream([new HumanMessage("hi")]));
      } catch (error) {
        return error;
      }
      return undefined;
    })();

    expect(failure).toBeInstanceOf(Error);
    expect(partialSpendOf(failure)?.usage.outputTokens).toBe(2);
  });

  it("an error event inside a 200 fails the call as an AzureError", async () => {
    const { connection } = fakeConnection([
      stream([delta("a"), { error: { code: "server_error", message: "boom" } }]),
    ]);

    const failure = await (async () => {
      try {
        await drain(await chatOn(connection).stream([new HumanMessage("hi")]));
      } catch (error) {
        return error;
      }
      return undefined;
    })();

    expect(failure).toBeInstanceOf(AzureError);
    expect(failure).toMatchObject({ code: "server_error" });
  });
});

describe("#1618 AC2: api key and Entra ID", () => {
  const TOKEN_URL = "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token";

  function entraOn(tokens: () => string) {
    const clock = newClock();
    const stub = routed(
      on("POST", TOKEN_URL, () => Response.json({ access_token: tokens(), expires_in: 3600 })),
    );
    return {
      clock,
      stub,
      source: new EntraTokenSource({
        entra: { clientId: "client-1", tenantId: "tenant-1", clientSecret: "s" },
        environment: {},
        fetch: stub.fetch,
        clock,
      }),
    };
  }

  it("sends the bearer, never an api-key header", async () => {
    let n = 0;
    const { source } = entraOn(() => `tok${String((n += 1))}`);
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);

    await chatOn(connection, { entra: source }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.headers.authorization).toBe("Bearer tok1");
    expect(sent[0]?.headers["api-key"]).toBeUndefined();
  });

  it("refreshes an expiring token before it ends, behind the requests that still have a valid one", async () => {
    let n = 0;
    const { source, clock, stub } = entraOn(() => `tok${String((n += 1))}`);
    const { connection, sent } = fakeConnection([() => completion({ content: "x" })]);
    const model = chatOn(connection, { entra: source });

    await model.invoke([new HumanMessage("a")]);
    await clock.advance(milliseconds(55 * 60_000));
    // the token in hand still holds: this request uses it, and one exchange runs behind it
    await model.invoke([new HumanMessage("b")]);
    for (let turn = 0; turn < 20; turn += 1) await nextTurn();
    await model.invoke([new HumanMessage("c")]);

    expect(sent.map((request) => request.headers.authorization)).toEqual([
      "Bearer tok1",
      "Bearer tok1",
      "Bearer tok2",
    ]);
    expect(stub.asked).toHaveLength(2);
  });

  it("a 401 drops the token, exchanges one new for every request in flight, and the call is made again", async () => {
    let n = 0;
    const { source, stub } = entraOn(() => `tok${String((n += 1))}`);
    const { connection, sent } = fakeConnection([
      () => apiError(401, "401"),
      () => apiError(401, "401"),
      () => completion({ content: "a" }),
      () => completion({ content: "b" }),
    ]);
    const model = chatOn(connection, { entra: source });

    const answers = await Promise.all([
      model.invoke([new HumanMessage("a")]),
      model.invoke([new HumanMessage("b")]),
    ]);

    expect(answers.map((answer) => answer.content).sort()).toEqual(["a", "b"]);
    expect(sent).toHaveLength(4);
    // one token at first, one new token for the retries of both
    expect(stub.asked).toHaveLength(2);
    expect(sent.slice(2).map((request) => request.headers.authorization)).toEqual([
      "Bearer tok2",
      "Bearer tok2",
    ]);
  });

  it("a 401 that comes again after the new token is the call's failure, not a loop", async () => {
    let n = 0;
    const { source } = entraOn(() => `tok${String((n += 1))}`);
    const { connection, sent } = fakeConnection([() => apiError(401, "401")]);

    const failure = await chatOn(connection, { entra: source })
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AzureError);
    expect(failure).toMatchObject({ status: 401 });
    expect(sent).toHaveLength(2);
  });

  it("an api key's 401 is not retried: a key is not renewed", async () => {
    const { connection, sent } = fakeConnection([apiError(401, "401")]);

    await expect(chatOn(connection).invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
      AzureError,
    );
    expect(sent).toHaveLength(1);
  });

  it("surfaces a 429 as an AzureError carrying the status the retry policy and failover read", async () => {
    const { connection } = fakeConnection([apiError(429, "429")]);

    const failure = await chatOn(connection)
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ status: 429, code: "429" });
  });
});
