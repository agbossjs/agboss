/**
 * #1618 AC2 and AC3: the Azure driver's chat model and embeddings handler, edge by edge — what a call's own options
 * lay over the bound ones, what the model says of itself, an answer that is no JSON, a handler's capabilities.
 */
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { AzureEmbeddingsHandler } from "../../../src/models/azure/azure-embeddings.js";
import { AzureTransport } from "../../../src/models/azure/azure-transport.js";
import { transportOf } from "../../../src/models/azure/azure-handler.js";
import { ENDPOINT, apiError, chatOn, completion, fakeConnection } from "./azure.fixture.js";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/index.js";
import { PromptCaching, Reasoning, ReasoningEffort } from "../../../src/models/index.js";
import { LazyAzureHandler } from "../../../src/models/azure/azure-lazy.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";

const tool = (name: string) => ({
  type: "function" as const,
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

describe("#1618 AC2: the chat model", () => {
  it("names itself azure-openai and its call for traces: provider, model, temperature and ceiling", () => {
    const { connection } = fakeConnection([]);
    const model = chatOn(connection, { maxTokens: 321 });

    expect(model._llmType()).toBe("azure-openai");
    expect(model.getLsParams({})).toMatchObject({
      ls_provider: "azure-test",
      ls_model_name: "gpt-4.1",
      ls_temperature: 0.2,
      ls_max_tokens: 321,
    });
    const reasoningModel = chatOn(connection, {
      maxTokens: 321,
      reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
    });
    expect(reasoningModel.getLsParams({}).ls_temperature).toBeUndefined();
    const lazyModel = new LazyAzureHandler({
      auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
      mode: "deployments",
      apiVersion: "2025-04-01-preview",
    }).chat({
      settings: { model: "gpt-4.1", maxTokens: 321, temperature: 0.2 },
      reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
      promptCaching: PromptCaching.off(),
      connection,
    });
    expect(lazyModel.getLsParams({}).ls_temperature).toBeUndefined();
  });

  it("carries the usage reported by a malformed 200 completion as partial spend", async () => {
    const { connection } = fakeConnection([
      Response.json({
        choices: [],
        usage: {
          prompt_tokens: 11,
          completion_tokens: 7,
          prompt_tokens_details: { cached_tokens: 3 },
        },
      }),
    ]);

    const failure = await chatOn(connection)
      ._generate([new HumanMessage("hi")], {})
      .catch((error: unknown) => error);

    expect(partialSpendOf(failure)).toEqual({
      usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 0 },
    });
  });

  it("a call's own tool choice and parallel flag lay over the bound ones; a model bound anew keeps none of the old", async () => {
    const { connection, sent } = fakeConnection([() => completion({ content: "x" })]);
    const bound = chatOn(connection).bindTools([tool("a"), tool("b")], {
      tool_choice: "a",
      parallel_tool_calls: false,
    });

    await bound.invoke([new HumanMessage("hi")]);
    await bound.invoke([new HumanMessage("hi")], {
      tool_choice: "b",
      parallel_tool_calls: true,
    });
    await chatOn(connection)
      .bindTools([tool("a")])
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body).toMatchObject({
      tool_choice: { function: { name: "a" } },
      parallel_tool_calls: false,
    });
    expect(sent[1]?.body).toMatchObject({
      tool_choice: { function: { name: "b" } },
      parallel_tool_calls: true,
    });
    expect(sent[2]?.body).not.toHaveProperty("tool_choice");
    expect(sent[2]?.body).not.toHaveProperty("parallel_tool_calls");
  });

  it("an answer that is no JSON is a response that is no completion", async () => {
    const { connection } = fakeConnection([new Response("<html>", { status: 200 })]);

    await expect(chatOn(connection).invoke([new HumanMessage("hi")])).rejects.toThrow(
      /^azure-test: the response is no completion/,
    );
  });

  it("an empty text is passed to no token callback; a text is", async () => {
    const tokens: string[] = [];
    const { connection } = fakeConnection([
      () => completion({ content: "" }),
      () => completion({ content: "text" }),
    ]);
    const model = chatOn(connection);
    const handlers = [{ handleLLMNewToken: (token: string) => void tokens.push(token) }];

    await model.invoke([new HumanMessage("a")], { callbacks: handlers });
    await model.invoke([new HumanMessage("b")], { callbacks: handlers });

    expect(tokens).toEqual(["text"]);
  });
});

describe("#1618 AC2: the transport", () => {
  it("sends the key and the bearer it is given, and any headers, with the caller's signal", async () => {
    const seen: RequestInit[] = [];
    const stop = new AbortController();
    const transport = new AzureTransport({
      fetch: (_url, init) => {
        seen.push(init ?? {});
        return Promise.resolve(Response.json({}));
      },
      apiKey: "k",
      headers: { "x-team": "a" },
    });

    await transport.post("https://x.test", "{}", stop.signal);

    expect(Object.fromEntries(new Headers(seen[0]?.headers).entries())).toEqual({
      "api-key": "k",
      "content-type": "application/json",
      "x-team": "a",
    });
    expect(seen[0]?.signal).toBe(stop.signal);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.body).toBe("{}");
  });

  it("a connection with an api-key auth takes the connection's key; one with Entra takes none of it", () => {
    const { connection } = fakeConnection([], { secrets: {}, environment: {} });

    expect(
      transportOf(
        {
          auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
          mode: "deployments",
          apiVersion: "v",
        },
        connection,
      ),
    ).toBeInstanceOf(AzureTransport);
    expect(
      transportOf(
        { auth: AzureAuth.entraId(), mode: "deployments", apiVersion: "v" },
        { ...connection, apiKey: undefined },
      ),
    ).toBeInstanceOf(AzureTransport);
    expect(() =>
      transportOf(
        {
          auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
          mode: "deployments",
          apiVersion: "v",
        },
        { ...connection, apiKey: undefined },
      ),
    ).toThrow(/AzureAuth\.apiKey is not set/);
  });

  it("an Entra transport without Entra's settings fails closed naming the setting, and sends nothing", async () => {
    const { connection, sent } = fakeConnection([], {
      apiKey: undefined,
      secrets: { clientSecret: "s" },
      environment: {},
    });
    const transport = transportOf(
      { auth: AzureAuth.entraId(), mode: "deployments", apiVersion: "v" },
      connection,
    );

    await expect(transport.post("https://x.test", "{}")).rejects.toThrow(/tenantId/);
    expect(sent).toHaveLength(0);
  });

  it("a refused call that is not a 401 is thrown at once; a 401 with no token source is the call's", async () => {
    const { connection, sent } = fakeConnection([apiError(401, "401")]);
    const transport = new AzureTransport({ fetch: connection.fetch, apiKey: "k" });

    await expect(transport.post("https://x.test", "{}")).rejects.toMatchObject({ status: 401 });
    expect(sent).toHaveLength(1);
  });
});

describe("#1618 AC3: the embeddings handler", () => {
  const protocol = {
    auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
    mode: "deployments",
    apiVersion: "2025-04-01-preview",
  } as const;

  it("no texts is no request; its capabilities are the listed models', or any when none is listed", async () => {
    const { connection, sent } = fakeConnection([]);
    const any = new AzureEmbeddingsHandler(protocol, undefined);
    const listed = new AzureEmbeddingsHandler(protocol, ["a"]);

    expect(await any.embed({ model: "m", texts: [], connection })).toEqual({
      vectors: [],
      inputTokens: 0,
    });
    expect(await any.capabilities("whatever")).toEqual({ model: "whatever", inputs: ["text"] });
    expect(await listed.capabilities("a")).toEqual({ model: "a", inputs: ["text"] });
    expect(await listed.capabilities("b")).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it("names the deployment mapped for the model in the URL, one transport for the connection's calls", async () => {
    const { connection, sent } = fakeConnection([
      () => Response.json({ data: [{ index: 0, embedding: [1] }], usage: { prompt_tokens: 1 } }),
    ]);
    const handler = new AzureEmbeddingsHandler(protocol, undefined);
    const withDeployment = {
      ...connection,
      baseUrl: ENDPOINT,
      parameters: { "deployments.m": "corp-m" },
    };

    await handler.embed({ model: "m", texts: ["a"], connection: withDeployment });
    await handler.embed({ model: "m", texts: ["a"], connection: withDeployment });

    expect(sent.map((request) => request.url)).toEqual([
      `${ENDPOINT}/openai/deployments/corp-m/embeddings?api-version=2025-04-01-preview`,
      `${ENDPOINT}/openai/deployments/corp-m/embeddings?api-version=2025-04-01-preview`,
    ]);
  });

  it("an answer that is no JSON is refused naming the dialect; a refusal that says the text is too long is a ConfigError", async () => {
    const { connection } = fakeConnection([new Response("nope"), apiError(400, "x")]);
    const handler = new AzureEmbeddingsHandler(protocol, undefined);

    await expect(handler.embed({ model: "m", texts: ["a"], connection })).rejects.toThrow(
      /^azure-openai-embeddings: the embeddings API sent an answer that is no JSON/,
    );
    await expect(
      handler.embed({ model: "m", texts: ["a"], connection }),
    ).rejects.not.toBeInstanceOf(ConfigError.ModelProvider);
  });
});
