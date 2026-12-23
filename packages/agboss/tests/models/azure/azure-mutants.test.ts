/**
 * #1618 AC2, AC3 and AC4: the edges of the Azure OpenAI driver that a changed line must not get past — the
 * anchors of the model families, what a refused message says, what the estimate of a broken stream holds, one
 * token source for the calls of a connection, the exact shape of a body, a chunk and a usage.
 */
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import type { AIMessageChunk, BaseMessage } from "../../../src/langchain-adapter/messages.js";
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { EntraTokenSource } from "../../../src/cloud/azure-entra-auth.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { secret } from "../../../src/environments/secret.js";
import { driverHandlerOf } from "../../../src/models/model-driver.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { blockOfPart } from "../../../src/models/content.js";
import { EventStreamError } from "../../../src/models/calls/event-stream-guard.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import {
  azureCapabilitiesOf,
  isReasoningModel,
} from "../../../src/models/azure/azure-capabilities.js";
import {
  AzureOpenAIDriver,
  AzureOpenAIEmbeddingsDriver,
} from "../../../src/models/azure/azure-drivers.js";
import { AzureEmbeddingsHandler } from "../../../src/models/azure/azure-embeddings.js";
import { AzureError } from "../../../src/models/azure/azure-errors.js";
import { AzureHandler } from "../../../src/models/azure/azure-handler.js";
import { chatMessagesOf } from "../../../src/models/azure/azure-messages.js";
import { messageOfResponse } from "../../../src/models/azure/azure-response.js";
import { CompletionAssembly } from "../../../src/models/azure/azure-stream.js";
import { AzureTransport } from "../../../src/models/azure/azure-transport.js";
import { azureRequestOf } from "../../../src/models/azure/azure-url.js";
import { callUsageOf, usageMetadataOf } from "../../../src/models/azure/azure-usage.js";
import { chatBodyOf, type ChatWireInput } from "../../../src/models/azure/azure-wire.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { newClock, on, routed } from "../../cloud/cloud.fixture.js";
import {
  ENDPOINT,
  SERVED,
  apiError,
  chatOn,
  completion,
  delta,
  drain,
  fakeConnection,
  finish,
  stream,
  toolDelta,
  usageChunk,
  usageOf,
  aiOf,
} from "./azure.fixture.js";

const failureOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
};

/** A message the types would not let through: a block or a call of the shape a JS caller sends. */
const loose = (message: object): BaseMessage => message as BaseMessage;

describe("#1618 AC4: the families of a model are told by how its name begins", () => {
  it("a name that holds a family's name later on is not of that family", () => {
    expect(azureCapabilitiesOf("corp-gpt-4o", "deployments", undefined)).toBeUndefined();
    expect(azureCapabilitiesOf("gpt-4x", "deployments", undefined)).toBeUndefined();
    expect(azureCapabilitiesOf("gpt-4", "deployments", undefined)).toMatchObject({
      model: "gpt-4",
    });
    expect(isReasoningModel("gpt-4-o1")).toBe(false);
    expect(isReasoningModel("o1")).toBe(true);
  });

  it("inputs and caching are told by the beginning too: a gpt-4 snapshot named after another family keeps the plain ones", () => {
    const named = (model: string) => azureCapabilitiesOf(model, "deployments", undefined);

    expect(named("gpt-4-gpt-4o")?.inputs).toEqual(["text", "image"]);
    expect(named("gpt-4-gpt-4.5")?.inputs).toEqual(["text", "image"]);
    expect(named("gpt-4-o1-mini")?.inputs).toEqual(["text", "image"]);
    expect(named("gpt-4-gpt-3.5")?.inputs).toEqual(["text", "image"]);
    expect(named("gpt-4-gpt-4.1")?.promptCaching).toBeUndefined();
    expect(named("gpt-4.1")?.promptCaching?.supported).toBe(true);
  });
});

describe("#1618 AC2: what a call that fails mid-stream had used", () => {
  it("its input is an estimate of one token per three characters of the body, with no bytes of media in it", async () => {
    const { connection, sent } = fakeConnection([stream([delta("ab")])]);
    const image = blockOfPart({ kind: "image", mediaType: "image/png", data: "A".repeat(3000) });
    const pdf = blockOfPart({
      kind: "file",
      mediaType: "application/pdf",
      data: "B".repeat(3000),
      filename: "a.pdf",
    });
    const model = chatOn(connection);

    const failure = await failureOf(async () => {
      await drain(
        model._streamResponseChunks(
          [new HumanMessage({ content: [{ type: "text", text: "look" }, image, pdf] })],
          {},
        ),
      );
    });

    const body = JSON.stringify(sent[0]?.body)
      .replace(/"url":"data:image[^"]*"/, '""')
      .replace(/"file_data":"data:application[^"]*"/, '""');
    expect(body).not.toContain("data:");
    expect(partialSpendOf(failure)?.usage.inputTokens).toBe(Math.ceil(body.length / 3));
  });

  it("a stream that ends before its usage says so in those words, and a call that fails before any chunk is the original failure", async () => {
    const { connection } = fakeConnection([stream([])]);
    const model = chatOn(connection);

    const ended = await failureOf(() =>
      drain(model._streamResponseChunks([new HumanMessage("a")], {})),
    );

    expect(ended).toBeInstanceOf(EventStreamError);
    expect((ended as Error).message).toBe("the stream ended before its usage");
    expect(partialSpendOf(ended)).toBeUndefined();

    // a body that fails with a value that is no error object: it is the call's failure as it is
    const refused = "refused, not an error object";
    const thrown = fakeConnection([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(refused);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ]);
    const failure = await failureOf(() =>
      drain(chatOn(thrown.connection)._streamResponseChunks([new HumanMessage("a")], {})),
    );
    expect(failure).toBe(refused);
  });

  it("tells the run manager the tokens of the text, never the empty ones of a tool call or of the usage", async () => {
    const { connection } = fakeConnection([
      stream([
        delta("ab"),
        toolDelta(0, { id: "c1", function: { name: "f", arguments: "{}" } }),
        delta("cd"),
        finish("tool_calls"),
        usageChunk(),
      ]),
    ]);
    const tokens: string[] = [];
    const chunkTexts: (string | undefined)[] = [];

    await drain(
      await chatOn(connection).stream([new HumanMessage("hi")], {
        callbacks: [
          {
            handleLLMNewToken(
              token: string,
              _index?: unknown,
              _runId?: unknown,
              _parent?: unknown,
              _tags?: unknown,
              fields?: { chunk?: { text: string } },
            ) {
              tokens.push(token);
              chunkTexts.push(fields?.chunk?.text);
            },
          },
        ],
      }),
    );

    expect(tokens).toEqual(["ab", "cd"]);
    // each token comes with the chunk it is of
    expect(chunkTexts).toEqual(["ab", "cd"]);
  });
});

describe("#1618 AC2: a request the model cannot send", () => {
  it("a content block of no known kind is the call's refusal as a ConfigError, not a refused input", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "x" })]);

    const failure = await chatOn(connection)
      .invoke([loose({ type: "human", content: [{ type: "video_url" }] })])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure).not.toBeInstanceOf(ModelCallError);
    expect(sent).toHaveLength(0);
  });

  it("a part the model cannot take names the provider and the model that refused it", async () => {
    const { connection } = fakeConnection([completion({ content: "x" })]);
    const sound = blockOfPart({ kind: "audio", mediaType: "audio/xyz", data: "QUJD" });

    const failure = await chatOn(connection)
      .invoke([new HumanMessage({ content: [sound] })])
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: "model.unsupported-input",
      provider: "azure-test",
      model: "gpt-4.1",
    });
  });
});

describe("#1618 AC2: the conversation, block by block", () => {
  const refusal = (message: BaseMessage) => {
    try {
      chatMessagesOf([message], "azure-test");
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it.each([
    ["a block of another type that carries a text", { type: "image_url", text: "x" }],
    ["a text block whose text is no string", { type: "text", text: 5 }],
    ["a text block with no text", { type: "text" }],
  ])("a system prompt with %s is refused naming the block", (_name, block) => {
    const failure = refusal(loose({ type: "system", content: [block] }));

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect((failure as Error).message).toBe(
      `azure-test: the Azure OpenAI driver cannot send a "${block.type}" content block of the system prompt`,
    );
  });

  it.each([
    ["a block of another type that carries a text", { type: "image_url", text: "x" }],
    ["a text block whose text is no string", { type: "text", text: 5 }],
    ["a text block with no text", { type: "text" }],
  ])("a user message with %s is refused naming the block", (_name, block) => {
    const failure = refusal(loose({ type: "human", content: [block] }));

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect((failure as Error).message).toBe(
      `azure-test: the Azure OpenAI driver cannot send a "${block.type}" content block`,
    );
  });

  it("an assistant message is refused for a block that is no text, and for a call with no id or an empty one", () => {
    expect(
      (refusal(loose({ type: "ai", content: [{ type: "text", text: 5 }] })) as Error).message,
    ).toBe(
      'azure-test: the Azure OpenAI driver cannot send a "text" content block of an assistant message',
    );
    for (const id of [undefined, ""]) {
      const failure = refusal(
        loose({ type: "ai", content: "", tool_calls: [{ id, name: "a", args: {} }] }),
      );
      expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
      expect((failure as Error).message).toBe(
        "azure-test: the Azure OpenAI driver cannot send a tool call without an id",
      );
    }
    // a tool result may not hold a block of another type either
    expect(
      (
        refusal(
          new ToolMessage({ content: [{ type: "image_url" }] as never, tool_call_id: "t" }),
        ) as Error
      ).message,
    ).toBe(
      'azure-test: the Azure OpenAI driver cannot send a "image_url" content block of a tool result',
    );
  });

  it("an assistant message with no tool calls at all is its text, and one with an empty text and no calls keeps the empty text", () => {
    expect(chatMessagesOf([loose({ type: "ai", content: "hi" })], "azure-test")).toEqual([
      { role: "assistant", content: "hi" },
    ]);
    expect(chatMessagesOf([new AIMessage("")], "azure-test")).toEqual([
      { role: "assistant", content: "" },
    ]);
    expect(chatMessagesOf([new SystemMessage("s"), new HumanMessage("u")], "azure-test")).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ]);
  });
});

describe("#1618 AC2: an answer, edge by edge", () => {
  const answer = (message: Record<string, unknown>, fields: Record<string, unknown> = {}) => ({
    id: "c1",
    model: SERVED,
    choices: [{ finish_reason: "stop", message: { role: "assistant", ...message } }],
    usage: usageOf(),
    ...fields,
  });

  it("a call with no arguments, or empty ones, has none; a body with no model, or an empty one, is no completion", () => {
    const withCall = (fn: Record<string, unknown>) =>
      messageOfResponse(answer({ tool_calls: [{ id: "c", function: { name: "f", ...fn } }] }), "p")
        .message.tool_calls;

    expect(withCall({})).toEqual([{ id: "c", name: "f", args: {}, type: "tool_call" }]);
    expect(withCall({ arguments: "" })).toEqual([
      { id: "c", name: "f", args: {}, type: "tool_call" },
    ]);
    expect(() => messageOfResponse(answer({ content: "x" }, { model: undefined }), "p")).toThrow(
      /it names no model/,
    );
    expect(() => messageOfResponse(answer({ content: "x" }, { model: "" }), "p")).toThrow(
      /it names no model/,
    );
  });

  it("the finish reason a function call stops for is a tool call; any other is its own text", () => {
    const finishOf = (reason: unknown) =>
      messageOfResponse(
        {
          ...answer({ content: "x" }),
          choices: [{ finish_reason: reason, message: { content: "x" } }],
        },
        "p",
      ).message.response_metadata.finish_reason;

    expect(finishOf("function_call")).toBe("tool_calls");
    expect(finishOf("stop")).toBe("stop");
    expect(finishOf("length")).toBe("length");
    expect(finishOf("tool_calls")).toBe("tool_calls");
    expect(finishOf("content_filter")).toBe("content_filter");
    expect(finishOf("new_reason")).toBe("new_reason");
  });
});

describe("#1618 AC2: the usage", () => {
  it("names the cached count when it is wrong, and totals the input and the output", () => {
    const cached = (value: unknown) => () =>
      callUsageOf(usageOf({ prompt_tokens_details: { cached_tokens: value } }), "p");

    expect(cached(1.5)).toThrow(
      "p: the response's usage.prompt_tokens_details.cached_tokens is not a whole number of tokens from 0",
    );
    expect(cached(-1)).toThrow(/usage\.prompt_tokens_details\.cached_tokens is not a whole number/);
    expect(usageMetadataOf(callUsageOf(usageOf(), "p")).total_tokens).toBe(15);
    expect(
      usageMetadataOf({ inputTokens: 7, outputTokens: 2, cacheReadTokens: 0, reasoningTokens: 0 })
        .total_tokens,
    ).toBe(9);
  });
});

describe("#1618 AC2: a stream assembled chunk by chunk", () => {
  const assembly = () => new CompletionAssembly("azure-test", 3);
  const usageOnly = { choices: [], usage: usageOf() };

  it("an event that is no record says nothing and counts for nothing", () => {
    const stream = assembly();

    expect(stream.handle("junk")).toBeUndefined();
    expect(stream.handle(42)).toBeUndefined();
    expect(stream.spent).toBeUndefined();
  });

  it("the usage chunk alone has no text; a call chunk with no id, name or arguments carries only its index, its type and no arguments", () => {
    const stream = assembly();
    const call = stream.handle(toolDelta(1, {}));
    const last = stream.handle({ model: SERVED, ...usageOnly });

    expect(last?.text).toBe("");
    expect(call?.text).toBe("");
    expect(call?.message).toMatchObject({
      tool_call_chunks: [{ type: "tool_call_chunk", index: 1, args: "" }],
    });
    const [only] = aiOf(call)?.tool_call_chunks ?? [];
    expect(Object.keys(only ?? {}).sort()).toEqual(["args", "index", "type"]);
    expect(stream.spent?.usage.outputTokens).toBe(0);
  });

  it("an id or a name that is no text is not kept, and a call with neither arguments nor text counts no characters", () => {
    const stream = assembly();
    const call = stream.handle(toolDelta(0, { id: 7, function: { name: 8, arguments: 9 } }));

    const [only] = aiOf(call)?.tool_call_chunks ?? [];
    expect(only).toEqual({ type: "tool_call_chunk", index: 0, args: "" });
    expect(stream.spent?.usage.outputTokens).toBe(0);
  });

  it("a text chunk has no call chunks, and a chunk without a choice has no chunk", () => {
    const stream = assembly();

    const text = stream.handle(delta("hello"));

    expect(aiOf(text)?.tool_call_chunks).toEqual([]);
    expect(stream.handle({ choices: [], model: SERVED })).toBeUndefined();
  });

  it("the model is the last one named as a text: an empty or no-text one names nothing, and an earlier one stays", () => {
    const named = assembly();
    named.handle({ model: SERVED, choices: [] });
    const kept = named.handle({ model: "", ...usageOnly });
    expect(kept?.message.response_metadata).toMatchObject({ model_name: SERVED });

    for (const model of ["", 5, undefined]) {
      const anonymous = assembly();
      expect(() => anonymous.handle({ model, ...usageOnly })).toThrow("the stream names no model");
    }
  });

  it("the finish reason is the last one that is a text: a null one after it takes nothing back", () => {
    const stream = assembly();
    stream.handle({ model: SERVED, choices: [{ delta: {}, finish_reason: "length" }] });
    stream.handle({ choices: [{ delta: {}, finish_reason: null }] });
    stream.handle({ choices: [{ delta: {}, finish_reason: 5 }] });

    const last = stream.handle(usageOnly);

    expect(last?.message.response_metadata).toMatchObject({ finish_reason: "length" });
  });
});

describe("#1618 AC2: the model before it is loaded", () => {
  it("names itself for traces from its settings as a chat model, before anything is loaded", () => {
    const { connection } = fakeConnection([]);
    const handler = driverHandlerOf(
      AzureOpenAIDriver({ endpoint: ENDPOINT, auth: AzureAuth.apiKey(secret("K")) }),
    );

    const model = handler.chat?.({
      settings: { model: "gpt-4.1", temperature: 0.3, maxTokens: 77 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection,
    });

    expect(model?.getLsParams({})).toEqual({
      ls_provider: "azure-test",
      ls_model_type: "chat",
      ls_model_name: "gpt-4.1",
      ls_temperature: 0.3,
      ls_max_tokens: 77,
    });
  });
});

describe("#1618 AC2: the transport", () => {
  it("a call that is not a 401 is thrown at once even with a token source, and nothing is exchanged again", async () => {
    let tokens = 0;
    const stub = routed(
      on("POST", "https://login.microsoftonline.com/", () => {
        tokens += 1;
        return Response.json({ access_token: `tok${String(tokens)}`, expires_in: 3600 });
      }),
    );
    const source = new EntraTokenSource({
      entra: { clientId: "c", tenantId: "t", clientSecret: "s" },
      environment: {},
      fetch: stub.fetch,
      clock: newClock(),
    });
    const { connection, sent } = fakeConnection([apiError(500, "server_error")]);
    const transport = new AzureTransport({ fetch: connection.fetch, entra: source });

    const failure = await failureOf(() => transport.post("https://x.test", "{}"));

    expect(failure).toBeInstanceOf(AzureError);
    expect(failure).toMatchObject({ status: 500 });
    expect(sent).toHaveLength(1);
    expect(tokens).toBe(1);
  });

  it("a 401 of an api key is thrown at once, and the key is sent as it was given", async () => {
    const { connection, sent } = fakeConnection([apiError(401, "401")]);
    const transport = new AzureTransport({ fetch: connection.fetch, apiKey: "k" });

    await expect(transport.post("https://x.test", "{}")).rejects.toMatchObject({ status: 401 });
    expect(sent).toHaveLength(1);
  });
});

describe("#1618 AC2: the address", () => {
  it("every slash that ends the endpoint is dropped, not only the last", () => {
    const route = {
      mode: "v1",
      apiVersion: "v",
      endpoint: `${ENDPOINT}///`,
      deployment: "d",
    } as const;

    expect(azureRequestOf(route, "embeddings").url).toBe(`${ENDPOINT}/openai/v1/embeddings`);
  });
});

describe("#1618 AC2: the body, to the key", () => {
  const input = (extra: Partial<ChatWireInput> = {}): ChatWireInput => ({
    provider: "azure-test",
    model: "o4-mini",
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

  it("reasoning with no effort and reasoning off send no effort field at all, not an empty one", () => {
    expect(Object.keys(chatBodyOf(input()))).toEqual(["messages", "max_completion_tokens"]);
    expect(
      Object.keys(chatBodyOf(input({ reasoning: Reasoning.on({ budget: { tokens: 2048 } }) }))),
    ).toEqual(["messages", "max_completion_tokens"]);
  });
});

describe("#1618 AC2: the drivers keep only what they were given", () => {
  const entra = AzureAuth.entraId({ clientId: "c", tenantId: "t", clientSecret: secret("S") });

  it("a driver with Entra and no headers keeps no key and no headers; the factory is named in what it recorded", () => {
    const driver = AzureOpenAIDriver({ endpoint: ENDPOINT, auth: entra });

    expect(Object.keys(driver.settings)).not.toContain("apiKey");
    expect(Object.keys(driver.settings)).not.toContain("headers");
    expect(recordedOptionsOf(driver).map((recorded) => recorded.decorator)).toEqual([
      "AzureOpenAIDriver",
    ]);
  });

  it("an embeddings driver with no batch size has none in what identifies it; it is named, and says where it is", () => {
    const driver = AzureOpenAIEmbeddingsDriver({
      endpoint: ENDPOINT,
      auth: AzureAuth.apiKey(secret("K")),
    });

    expect(Object.keys(driver.requestFields)).toEqual(["mode", "apiVersion", "auth"]);
    expect(driver.describes).toBe(
      `azure-openai-embeddings ${ENDPOINT} (${driver.auth ?? ""}, deployments)`,
    );
    expect(driver.describes.length).toBeGreaterThan(30);
    expect(recordedOptionsOf(driver).map((recorded) => recorded.decorator)).toEqual([
      "AzureOpenAIEmbeddingsDriver",
    ]);
  });
});

describe("#1618 AC2: the token source of a connection", () => {
  const TOKEN = "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token";
  const protocol = {
    auth: AzureAuth.entraId(),
    mode: "deployments",
    apiVersion: "2025-04-01-preview",
  } as const;

  const entraConnection = (extra: object = {}) => {
    const clock = newClock();
    const stub = routed(
      on("POST", "https://login.microsoftonline.com/", () =>
        Response.json({ access_token: "tok", expires_in: 3600 }),
      ),
      on("POST", ENDPOINT, () =>
        Response.json({
          data: [{ index: 0, embedding: [1] }],
          usage: { prompt_tokens: 1 },
          ...completionBody(),
        }),
      ),
    );
    return {
      stub,
      connection: {
        provider: "azure-test",
        baseUrl: ENDPOINT,
        apiKey: "must-not-be-sent",
        fetch: stub.fetch,
        send: stub.fetch,
        clock,
        parameters: { clientId: "client-1", tenantId: "tenant-1" },
        secrets: { clientSecret: "s" },
        environment: {},
        ...extra,
      },
    };
  };
  const tokensAsked = (stub: { asked: { url: string }[] }) =>
    stub.asked.filter((asked) => asked.url === TOKEN).length;

  it("the chat calls of one connection share one token exchange, and an Entra call sends no api key", async () => {
    const { stub, connection } = entraConnection();
    const handler = new AzureHandler(protocol);
    const request = {
      settings: { model: "gpt-4.1", temperature: 0, maxTokens: 10 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection,
    };

    await handler.chat(request).invoke([new HumanMessage("a")]);
    await handler.chat(request).invoke([new HumanMessage("b")]);

    expect(tokensAsked(stub)).toBe(1);
    const calls = stub.asked.filter((asked) => asked.url !== TOKEN);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.headers.authorization)).toEqual(["Bearer tok", "Bearer tok"]);
    expect(calls.map((call) => call.headers["api-key"])).toEqual([undefined, undefined]);
  });

  it("the embeddings calls of one connection share one token exchange", async () => {
    const { stub, connection } = entraConnection();
    const handler = new AzureEmbeddingsHandler(protocol, undefined);

    await handler.embed({ model: "m", texts: ["a"], connection });
    await handler.embed({ model: "m", texts: ["a"], connection });

    expect(tokensAsked(stub)).toBe(1);
  });

  it("the tenant and the client come from the process's variables the connection carries, when no setting names them", async () => {
    const { stub, connection } = entraConnection({
      parameters: {},
      environment: { AZURE_TENANT_ID: "tenant-1", AZURE_CLIENT_ID: "client-env" },
    });

    await new AzureHandler(protocol)
      .chat({
        settings: { model: "gpt-4.1", temperature: 0, maxTokens: 10 },
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection,
      })
      .invoke([new HumanMessage("a")]);

    expect(tokensAsked(stub)).toBe(1);
    expect(stub.asked[0]?.body).toContain("client_id=client-env");
  });
});

/** The fields of a chat completion, for an answer that serves a chat call. */
function completionBody(): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    model: SERVED,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
    usage: usageOf(),
  };
}
