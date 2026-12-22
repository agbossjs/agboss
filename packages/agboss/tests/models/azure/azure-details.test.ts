/**
 * #1618 AC2 and AC4: the edges of the Azure OpenAI driver's pieces — the capabilities by canonical name, the wire's
 * refusals and fields, the answers that are no completion, the usage, the stream's chunks and the errors.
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
import { EventStreamError } from "../../../src/models/calls/event-stream-guard.js";
import {
  azureCapabilitiesOf,
  isReasoningModel,
} from "../../../src/models/azure/azure-capabilities.js";
import {
  AzureError,
  errorOfObject,
  errorOfResponse,
} from "../../../src/models/azure/azure-errors.js";
import { chatMessagesOf } from "../../../src/models/azure/azure-messages.js";
import { messageOfResponse } from "../../../src/models/azure/azure-response.js";
import { CompletionAssembly } from "../../../src/models/azure/azure-stream.js";
import { azureRequestOf } from "../../../src/models/azure/azure-url.js";
import { callUsageOf } from "../../../src/models/azure/azure-usage.js";
import { chatBodyOf, type ChatWireInput } from "../../../src/models/azure/azure-wire.js";
import {
  CacheRetention,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../../src/models/index.js";
import { aiOf, usageOf } from "./azure.fixture.js";

describe("#1618 AC4: the capabilities of a model by its canonical name", () => {
  it.each([
    ["gpt-4.1", false, ["text", "image", "file"], true],
    ["gpt-4.1-mini", false, ["text", "image", "file"], true],
    ["gpt-4o", false, ["text", "image", "file"], true],
    ["gpt-4o-audio-preview", false, ["text", "image", "file", "audio"], true],
    ["gpt-4.5-preview", false, ["text", "image", "file"], false],
    ["gpt-4-turbo", false, ["text", "image"], false],
    ["gpt-35-turbo", false, ["text"], false],
    ["o1", true, ["text", "image"], false],
    ["o1-mini", true, ["text"], false],
    ["o3", true, ["text", "image"], false],
    ["o4-mini", true, ["text", "image"], false],
    ["gpt-5", true, ["text", "image"], false],
  ])("%s: reasoning %s, inputs %j, caching %s", (model, reasons, inputs, caches) => {
    const capabilities = azureCapabilitiesOf(model, "deployments", undefined);

    expect(capabilities?.model).toBe(model);
    expect(capabilities?.inputs).toEqual(inputs);
    expect(capabilities?.reasoning?.supported).toBe(reasons);
    expect(capabilities?.promptCaching?.supported ?? false).toBe(caches);
    expect(capabilities?.parameters).toEqual(
      reasons ? ["max_completion_tokens"] : ["temperature", "max_tokens", "max_completion_tokens"],
    );
    expect(isReasoningModel(model)).toBe(reasons);
  });

  it("a reasoning model must reason, with an effort of three (gpt-5: four) and no budget; the others do not", () => {
    expect(azureCapabilitiesOf("o4-mini", "deployments", undefined)?.reasoning).toEqual({
      supported: true,
      efforts: [ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High],
      budget: false,
      effortWithBudget: false,
      canTurnOff: false,
    });
    expect(azureCapabilitiesOf("gpt-5-mini", "deployments", undefined)?.reasoning?.efforts).toEqual(
      [ReasoningEffort.Minimal, ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High],
    );
    expect(azureCapabilitiesOf("gpt-4.1", "deployments", undefined)?.reasoning).toEqual({
      supported: false,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
  });

  it("caching: five minutes or a day, the three parts, on gpt-4.1 and gpt-4o", () => {
    expect(azureCapabilitiesOf("gpt-4.1", "v1", undefined)?.promptCaching).toEqual({
      supported: true,
      retentions: [CacheRetention.FiveMinutes, CacheRetention.OneDay],
      cachedParts: ["system-prompt", "tools", "history"],
    });
  });

  it("a catalog model is served in foundry mode or when listed, as a text model; otherwise it is not served", () => {
    const baseline = {
      model: "Phi-4",
      inputs: ["text"],
      parameters: ["temperature", "max_tokens"],
    };

    expect(azureCapabilitiesOf("Phi-4", "foundry", undefined)).toEqual(baseline);
    expect(azureCapabilitiesOf("Phi-4", "deployments", ["Phi-4"])).toEqual(baseline);
    expect(azureCapabilitiesOf("Phi-4", "v1", ["other"])).toBeUndefined();
    expect(azureCapabilitiesOf("Phi-4", "v1", undefined)).toBeUndefined();
    expect(azureCapabilitiesOf("text-embedding-3-small", "deployments", undefined)).toBeUndefined();
  });
});

describe("#1618 AC2: where each mode sends a request", () => {
  const route = { apiVersion: "2025-01-01", endpoint: "https://r.test/", deployment: "dep" };

  it("deployments names the deployment in the path and none in the body; v1 and foundry in the body", () => {
    expect(azureRequestOf({ ...route, mode: "deployments" }, "chat/completions")).toEqual({
      url: "https://r.test/openai/deployments/dep/chat/completions?api-version=2025-01-01",
      model: undefined,
    });
    expect(azureRequestOf({ ...route, mode: "v1" }, "embeddings")).toEqual({
      url: "https://r.test/openai/v1/embeddings",
      model: "dep",
    });
    expect(azureRequestOf({ ...route, mode: "foundry" }, "embeddings")).toEqual({
      url: "https://r.test/models/embeddings?api-version=2025-01-01",
      model: "dep",
    });
  });

  it("encodes the version and takes only a plain identifier as a deployment, at the very edges of one", () => {
    expect(azureRequestOf({ ...route, mode: "foundry", apiVersion: "a b&c" }, "x").url).toBe(
      "https://r.test/models/x?api-version=a%20b%26c",
    );
    for (const ok of ["a", "A1", "gpt-4.1", "a.b_c:d", "0abc"])
      expect(azureRequestOf({ ...route, mode: "deployments", deployment: ok }, "x").url).toContain(
        `/deployments/${ok}/`,
      );
    for (const bad of ["", "-a", ".a", "a/b", "a?b", "a b", "a#b", "é"])
      expect(
        () => azureRequestOf({ ...route, mode: "deployments", deployment: bad }, "x"),
        bad,
      ).toThrow(/a deployment name is not a plain identifier/);
  });
});

describe("#1618 AC2: the conversation, refused where it cannot be sent", () => {
  const of = (...messages: Parameters<typeof chatMessagesOf>[0]) =>
    chatMessagesOf(messages, "azure-test");

  it("system, user, assistant and tool messages in order; a user's blocks keep their files as the framework's parts", () => {
    const part = blockOfPart({ kind: "image", mediaType: "image/png", data: "QQ==" });

    expect(
      of(
        new SystemMessage("rules"),
        new HumanMessage({ content: [{ type: "text", text: "see" }, part] }),
        new AIMessage({
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
            { type: "thinking", thinking: "x" },
            { type: "reasoning" },
          ],
        }),
      ),
    ).toEqual([
      { role: "system", content: "rules" },
      { role: "user", content: [{ type: "text", text: "see" }, part] },
      { role: "assistant", content: "ab" },
    ]);
  });

  it("an assistant with calls and no text has null content; a tool result may be text blocks", () => {
    expect(
      of(
        new AIMessage({
          content: "",
          tool_calls: [{ id: "c", name: "n", args: { a: 1 }, type: "tool_call" }],
        }),
        new ToolMessage({
          content: [
            { type: "text", text: "x" },
            { type: "text", text: "y" },
          ],
          tool_call_id: "c",
        }),
      ),
    ).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c", type: "function", function: { name: "n", arguments: '{"a":1}' } }],
      },
      { role: "tool", tool_call_id: "c", content: "xy" },
    ]);
    expect(
      of(
        new AIMessage({
          content: "words",
          tool_calls: [{ id: "c", name: "n", args: {}, type: "tool_call" }],
        }),
      )[0]?.content,
    ).toBe("words");
  });

  it("a block, a call, a result or a message it cannot write is refused, naming what", () => {
    expect(() => of(new HumanMessage({ content: [{ type: "tool_use" }] }))).toThrow(
      /cannot send a "tool_use" content block$/,
    );
    expect(() => of(new SystemMessage({ content: [{ type: "image_url" }] }))).toThrow(
      /a "image_url" content block of the system prompt/,
    );
    expect(() => of(new AIMessage({ content: [{ type: "image_url" }] }))).toThrow(
      /of an assistant message/,
    );
    expect(() =>
      of(new ToolMessage({ content: [{ type: "image_url" }], tool_call_id: "c" })),
    ).toThrow(/of a tool result/);
    expect(() =>
      of(
        new AIMessage({
          content: "",
          tool_calls: [{ id: "", name: "n", args: {}, type: "tool_call" }],
        }),
      ),
    ).toThrow(/a tool call without an id/);
    expect(() => of({ type: "function", content: "x" } as never)).toThrow(/a "function" message/);
  });
});

describe("#1618 AC2: the request body", () => {
  const input = (extra: Partial<ChatWireInput> = {}): ChatWireInput => ({
    provider: "azure-test",
    model: "gpt-4.1",
    bodyModel: undefined,
    maxTokens: 100,
    temperature: 0.5,
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    messages: [new HumanMessage("hi")],
    tools: [],
    binding: {},
    stream: false,
    ...extra,
  });
  const tool = {
    type: "function" as const,
    function: { name: "t", description: "T", parameters: { type: "object", properties: {} } },
  };

  it("a model's body is messages, its ceiling and its temperature; the deployment of a body that names one comes first", () => {
    expect(chatBodyOf(input())).toEqual({
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 100,
      temperature: 0.5,
    });
    expect(Object.keys(chatBodyOf(input({ bodyModel: "corp" })))).toEqual([
      "model",
      "messages",
      "max_tokens",
      "temperature",
    ]);
    expect(chatBodyOf(input({ bodyModel: "corp" })).model).toBe("corp");
  });

  it("a reasoning model: max_completion_tokens, its effort when it has one, no temperature; with reasoning off, no effort", () => {
    const reasoner = input({ model: "o4-mini" });

    expect(
      chatBodyOf({ ...reasoner, reasoning: Reasoning.on({ effort: ReasoningEffort.High }) }),
    ).toMatchObject({
      max_completion_tokens: 100,
      reasoning_effort: "high",
    });
    expect(
      chatBodyOf({ ...reasoner, reasoning: Reasoning.on({ budget: { tokens: 10 } }) }),
    ).toEqual({
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 100,
    });
    expect(chatBodyOf(reasoner)).not.toHaveProperty("reasoning_effort");
    expect(chatBodyOf(reasoner)).not.toHaveProperty("temperature");
    expect(chatBodyOf(reasoner)).not.toHaveProperty("max_tokens");
  });

  it("tools, their choice and parallel_tool_calls go together, and only with tools", () => {
    const withTools = (binding: ChatWireInput["binding"]) =>
      chatBodyOf(input({ tools: [tool], binding }));

    expect(withTools({})).not.toHaveProperty("tool_choice");
    expect(withTools({})).not.toHaveProperty("parallel_tool_calls");
    expect(withTools({ tool_choice: "auto" }).tool_choice).toBe("auto");
    expect(withTools({ tool_choice: "none" }).tool_choice).toBe("none");
    expect(withTools({ tool_choice: "required" }).tool_choice).toBe("required");
    expect(withTools({ tool_choice: "any" }).tool_choice).toBe("required");
    expect(withTools({ tool_choice: "t" }).tool_choice).toEqual({
      type: "function",
      function: { name: "t" },
    });
    expect(withTools({ tool_choice: { type: "function" } }).tool_choice).toEqual({
      type: "function",
    });
    expect(withTools({ parallel_tool_calls: true }).parallel_tool_calls).toBe(true);
    expect(withTools({ parallel_tool_calls: false }).parallel_tool_calls).toBe(false);
    expect(
      chatBodyOf(input({ binding: { tool_choice: "t", parallel_tool_calls: false } })),
    ).not.toHaveProperty("tool_choice");
    expect(chatBodyOf(input({ binding: { parallel_tool_calls: false } }))).not.toHaveProperty(
      "parallel_tool_calls",
    );
  });

  it("caching: the key when there is one, the day only for a day; a stream asks for its usage", () => {
    const body = (promptCaching: PromptCaching, stream = false) =>
      chatBodyOf(input({ promptCaching, stream }));

    expect(body(PromptCaching.on())).not.toHaveProperty("prompt_cache_key");
    expect(body(PromptCaching.on({ key: "k" }))).toMatchObject({ prompt_cache_key: "k" });
    expect(body(PromptCaching.on({ key: "k" }))).not.toHaveProperty("prompt_cache_retention");
    expect(body(PromptCaching.on({ retention: CacheRetention.OneDay }))).toMatchObject({
      prompt_cache_retention: "24h",
    });
    expect(body(PromptCaching.off(), true)).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(body(PromptCaching.off())).not.toHaveProperty("stream");
  });
});

describe("#1618 AC2: an answer that is no completion, and its usage", () => {
  const answer = (body: unknown) => () => messageOfResponse(body, "azure-test");
  const completion = (message: unknown, extra: object = {}) => ({
    id: "c1",
    model: "gpt-4.1-2025",
    choices: [{ finish_reason: "stop", message }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
    ...extra,
  });
  const call = (fields: object) => ({
    id: "i",
    type: "function",
    function: { name: "n", arguments: "{}" },
    ...fields,
  });

  it.each([
    ["no body", undefined, /it holds no choice with a message/],
    ["no choices", { model: "m", choices: [] }, /it holds no choice with a message/],
    [
      "a choice with no message",
      { model: "m", choices: [{}] },
      /it holds no choice with a message/,
    ],
    ["no model", completion({ content: "x" }, { model: "" }), /it names no model/],
    [
      "a call with no function",
      completion({ tool_calls: [{ id: "i" }] }),
      /a tool call has no function/,
    ],
    [
      "a call whose arguments are no JSON",
      completion({ tool_calls: [call({ function: { name: "n", arguments: "{" } })] }),
      /arguments are no JSON/,
    ],
    [
      "a call with no id",
      completion({ tool_calls: [call({ id: undefined })] }),
      /no id, name or arguments object/,
    ],
    [
      "a call with no name",
      completion({ tool_calls: [call({ function: { arguments: "{}" } })] }),
      /no id, name or arguments object/,
    ],
    [
      "a call whose arguments are a list",
      completion({ tool_calls: [call({ function: { name: "n", arguments: "[]" } })] }),
      /no id, name or arguments object/,
    ],
  ])("%s is refused as azure-test: the response is no completion", (_name, body, why) => {
    expect(answer(body)).toThrow(ConfigError.ModelProvider);
    expect(answer(body)).toThrow(why);
    expect(answer(body)).toThrow(/^azure-test: the response is no completion: /);
  });

  it("reads text, calls (their arguments empty or JSON), the id and the finish reason", () => {
    const { message } = messageOfResponse(
      completion({
        content: "t",
        tool_calls: [
          call({ function: { name: "n", arguments: "" } }),
          call({ id: "j", function: { name: "m", arguments: '{"a":1}' } }),
        ],
      }),
      "p",
    );

    expect(message.content).toBe("t");
    expect(message.tool_calls).toMatchObject([
      { id: "i", name: "n", args: {} },
      { id: "j", name: "m", args: { a: 1 } },
    ]);
    expect(message.response_metadata).toMatchObject({
      id: "c1",
      model_name: "gpt-4.1-2025",
      model: "gpt-4.1-2025",
      finish_reason: "stop",
    });
    expect(messageOfResponse(completion({ content: null }), "p").message.content).toBe("");
  });

  it("maps each finish reason, and keeps an unknown one in its own words, none when there is none", () => {
    const finish = (reason?: unknown) =>
      messageOfResponse(
        {
          ...completion({ content: "x" }),
          choices: [{ message: { content: "x" }, finish_reason: reason }],
        },
        "p",
      ).message.response_metadata;

    expect(finish("stop")).toMatchObject({ finish_reason: "stop" });
    expect(finish("length")).toMatchObject({ finish_reason: "length" });
    expect(finish("tool_calls")).toMatchObject({ finish_reason: "tool_calls" });
    expect(finish("function_call")).toMatchObject({ finish_reason: "tool_calls" });
    expect(finish("content_filter")).toMatchObject({ finish_reason: "content_filter" });
    expect(finish("brand_new")).toMatchObject({ finish_reason: "brand_new" });
    expect(finish(null)).not.toHaveProperty("finish_reason");
    expect(
      messageOfResponse(completion({ content: "x" }, { id: 5 }), "p").message.response_metadata,
    ).not.toHaveProperty("id");
  });

  it("counts a usage with its details absent, and refuses one that is no count, naming the field", () => {
    expect(callUsageOf({ prompt_tokens: 5, completion_tokens: 2 }, "p")).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
    expect(
      callUsageOf(usageOf({ prompt_tokens_details: { cached_tokens: null } }), "p").cacheReadTokens,
    ).toBe(0);
    expect(
      callUsageOf(
        { prompt_tokens: 5, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 5 } },
        "p",
      ).cacheReadTokens,
    ).toBe(5);
    expect(() => callUsageOf({ completion_tokens: 2 }, "p")).toThrow(
      /usage.prompt_tokens is not a whole number/,
    );
    expect(() => callUsageOf({ prompt_tokens: 1 }, "p")).toThrow(
      /usage.completion_tokens is not a whole number/,
    );
    expect(() =>
      callUsageOf(
        { prompt_tokens: 5, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 6 } },
        "p",
      ),
    ).toThrow(/usage.prompt_tokens_details.cached_tokens/);
    expect(() =>
      callUsageOf(
        {
          prompt_tokens: 5,
          completion_tokens: 2,
          completion_tokens_details: { reasoning_tokens: "x" },
        },
        "p",
      ),
    ).toThrow(/usage.completion_tokens_details.reasoning_tokens/);
    expect(() => callUsageOf(undefined, "p")).toThrow(/the response carries no usage/);
  });
});

describe("#1618 AC2 and AC5: the stream assembled", () => {
  const chunk = (fields: object) => ({ id: "s1", model: "gpt-4.1-2025", ...fields });

  it("text and calls come in chunks; the usage, in a chunk of its own, ends it with the model and finish reason", () => {
    const assembly = new CompletionAssembly("p", 5);
    const out = [
      chunk({ choices: [], prompt_filter_results: [] }),
      chunk({ choices: [{ delta: { content: "hi" } }] }),
      chunk({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, id: "c", function: { name: "n", arguments: "{" } },
                { function: { arguments: "}" } },
              ],
            },
          },
        ],
      }),
      chunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      chunk({
        choices: [],
        usage: {
          prompt_tokens: 7,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
    ].map((event) => assembly.handle(event));

    expect(out[0]).toBeUndefined();
    expect(out[1]?.message.content).toBe("hi");
    expect(out[1]?.text).toBe("hi");
    expect(aiOf(out[2])?.tool_call_chunks).toEqual([
      { type: "tool_call_chunk", index: 1, id: "c", name: "n", args: "{" },
      { type: "tool_call_chunk", index: 0, args: "}" },
    ]);
    expect(out[3]).toBeUndefined();
    expect(aiOf(out[4])?.usage_metadata).toMatchObject({
      input_tokens: 7,
      output_tokens: 3,
      input_token_details: { cache_read: 4 },
    });
    expect(out[4]?.message.response_metadata).toMatchObject({
      id: "s1",
      model_name: "gpt-4.1-2025",
      finish_reason: "tool_calls",
    });
    expect(assembly.done).toBe(true);
  });

  it("a chunk that carries both content and usage gives both", () => {
    const assembly = new CompletionAssembly("p", 0);

    const both = assembly.handle(
      chunk({
        choices: [{ delta: { content: "x" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );

    expect(both?.message.content).toBe("x");
    expect(aiOf(both)?.usage_metadata).toMatchObject({ input_tokens: 1 });
  });

  it("chunks that say nothing say nothing: no record, no delta, an empty one, a call with no function", () => {
    const assembly = new CompletionAssembly("p", 0);

    expect(assembly.handle("x")).toBeUndefined();
    expect(assembly.handle(chunk({ choices: [{}] }))).toBeUndefined();
    expect(assembly.handle(chunk({ choices: [{ delta: { content: "" } }] }))).toBeUndefined();
    expect(
      aiOf(assembly.handle(chunk({ choices: [{ delta: { tool_calls: ["x"] } }] })))
        ?.tool_call_chunks,
    ).toEqual([]);
    expect(assembly.handle(chunk({ choices: "no" }))).toBeUndefined();
    expect(assembly.done).toBe(false);
  });

  it("an error inside the stream throws as an AzureError; usage with no model named is a stream that cannot be accounted", () => {
    expect(() =>
      new CompletionAssembly("p", 0).handle({ error: { code: "server_error", message: "boom" } }),
    ).toThrow(AzureError);
    expect(() =>
      new CompletionAssembly("p", 0).handle({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    ).toThrow(EventStreamError);
  });

  it("what a stream had spent: nothing before its first chunk, the estimated input and a quarter of the characters after", () => {
    const assembly = new CompletionAssembly("p", 42);
    expect(assembly.spent).toBeUndefined();

    assembly.handle(chunk({ choices: [{ delta: { content: "12345" } }] }));
    assembly.handle(
      chunk({ choices: [{ delta: { tool_calls: [{ function: { arguments: "123" } }] } }] }),
    );

    expect(assembly.spent).toEqual({
      usage: { inputTokens: 42, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });
});

describe("#1618 AC2: errors", () => {
  it("an error object is its code and message, cut short; an unnamed one is an api_error", () => {
    expect(errorOfObject({ code: 429, message: "slow" }, 429)).toMatchObject({
      status: 429,
      code: "429",
      message: "slow",
      name: "AzureError",
    });
    expect(errorOfObject({ message: "m".repeat(900) }).message).toHaveLength(500);
    expect(errorOfObject({ code: null }, 400)).toMatchObject({
      code: "api_error",
      message: "the call failed",
    });
    expect(errorOfObject("x")).toMatchObject({ status: 500, code: "api_error" });
  });

  it("an HTTP error is its body's error, else its status", async () => {
    expect(
      await errorOfResponse(
        Response.json({ error: { code: "content_filter", message: "blocked" } }, { status: 400 }),
      ),
    ).toMatchObject({
      status: 400,
      code: "content_filter",
      message: "blocked",
    });
    expect(await errorOfResponse(new Response("<html>", { status: 502 }))).toMatchObject({
      status: 502,
      code: "api_error",
      message: "the API answered 502",
    });
    expect(await errorOfResponse(Response.json({}, { status: 500 }))).toMatchObject({
      message: "the API answered 500",
    });
  });
});
