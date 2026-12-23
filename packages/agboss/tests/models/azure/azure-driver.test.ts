/**
 * #1618 AC2 and AC4: `AzureOpenAIDriver` and `AzureOpenAIEmbeddingsDriver` as values — their dialects, what they
 * keep of their settings (the key as the driver's own, the Entra settings and the deployments as parameters), and the
 * handler that loads on its first call over the connection a provider gives it.
 */
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { env, secret } from "../../../src/environments/index.js";
import { driverHandlerOf, isModelDriver } from "../../../src/models/model-driver.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import { LazyChatModel } from "../../../src/models/lazy-chat-model.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import {
  AzureOpenAIDriver,
  AzureOpenAIEmbeddingsDriver,
} from "../../../src/models/azure/azure-drivers.js";
import { deploymentOf } from "../../../src/models/azure/azure-url.js";
import { completion, fakeConnection } from "./azure.fixture.js";

const request = (model: string) => ({
  settings: { model, temperature: 0, maxTokens: 10 },
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
});

describe("#1618 AC2: AzureOpenAIDriver", () => {
  it("is a chat driver of the dialect azure-openai: the endpoint its base URL, the key its own, the mode and version its identity", () => {
    const key = secret("AZURE_OPENAI_KEY");
    const driver = AzureOpenAIDriver({
      endpoint: env("AZURE_OPENAI_ENDPOINT"),
      auth: AzureAuth.apiKey(key),
      deployments: { "gpt-4.1": env("AZURE_DEPLOYMENT"), "o4-mini": "corp-o4" },
      headers: { "x-team": "a" },
    });

    expect(isModelDriver(driver)).toBe(true);
    expect(driver.kind).toBe(ModelKind.Chat);
    expect(driver.dialect).toBe("azure-openai");
    expect(driver.settings.baseUrl).toEqual(env("AZURE_OPENAI_ENDPOINT"));
    expect(driver.settings.apiKey).toBe(key);
    expect(driver.settings.headers).toEqual({ "x-team": "a" });
    expect(driver.settings.parameters).toEqual({
      "deployments.gpt-4.1": env("AZURE_DEPLOYMENT"),
      "deployments.o4-mini": "corp-o4",
    });
    expect(driver.requestFields).toEqual({
      mode: "deployments",
      apiVersion: "2025-04-01-preview",
      auth: "api-key",
    });
    expect(driver.auth).toBe("azure-api-key");
  });

  it("an Entra driver has no key: its settings are parameters, its one secret apart", () => {
    const driver = AzureOpenAIDriver({
      endpoint: "https://x.test",
      mode: "foundry",
      apiVersion: "2024-05-01-preview",
      knownModels: ["Phi-4"],
      auth: AzureAuth.entraId({
        clientId: "c",
        tenantId: "t",
        clientSecret: secret("S"),
        scope: "s",
        authorityHost: "https://a.test",
      }),
    });

    expect(driver.settings.apiKey).toBeUndefined();
    expect(driver.settings.parameters).toEqual({
      clientId: "c",
      tenantId: "t",
      scope: "s",
      authorityHost: "https://a.test",
    });
    expect(Object.keys(driver.settings.secrets ?? {})).toEqual(["clientSecret"]);
    expect(driver.requestFields).toEqual({
      mode: "foundry",
      apiVersion: "2024-05-01-preview",
      auth: "entra-id",
      knownModels: ["Phi-4"],
    });
  });

  it("makes its handler lazily: a chat model that is the real one on its first call, the deployment mapped, the key as api-key", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "lazy" })], {
      parameters: { "deployments.gpt-4.1": "corp-gpt41" },
    });
    const handler = driverHandlerOf(
      AzureOpenAIDriver({
        endpoint: "https://res.openai.azure.com",
        auth: AzureAuth.apiKey(secret("K")),
      }),
    );

    const model = handler.chat?.({ ...request("gpt-4.1"), connection });
    const answer = await model?.invoke([new HumanMessage("hi")]);

    expect(model).toBeInstanceOf(LazyChatModel);
    expect(answer?.content).toBe("lazy");
    expect(sent[0]?.url).toContain(
      "/openai/deployments/corp-gpt41/chat/completions?api-version=2025-04-01-preview",
    );
    expect(sent[0]?.headers["api-key"]).toBe("azure-test-key");
  });

  it("an Entra driver's handler exchanges its token through the connection's fetch and sends the bearer", async () => {
    const { connection, sent } = fakeConnection(
      [
        () => Response.json({ access_token: "tok", expires_in: 3600 }),
        () => completion({ content: "ok" }),
      ],
      {
        apiKey: undefined,
        parameters: { clientId: "c", tenantId: "t" },
        secrets: { clientSecret: "s" },
        environment: {},
      },
    );
    const handler = driverHandlerOf(
      AzureOpenAIDriver({
        endpoint: "https://res.openai.azure.com",
        auth: AzureAuth.entraId({ clientId: "c", tenantId: "t", clientSecret: secret("S") }),
      }),
    );

    await handler.chat?.({ ...request("gpt-4.1"), connection }).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).toBe("https://login.microsoftonline.com/t/oauth2/v2.0/token");
    expect(sent[1]?.headers.authorization).toBe("Bearer tok");
  });

  it("serves capabilities by the canonical model, through the handler, with no request", async () => {
    const { connection, sent } = fakeConnection([]);
    const handler = driverHandlerOf(
      AzureOpenAIDriver({
        endpoint: "https://x.test",
        auth: AzureAuth.entraId(),
        deployments: { "o4-mini": "corp-o4" },
      }),
    );

    expect((await handler.capabilities?.("o4-mini", connection))?.parameters).toEqual([
      "max_completion_tokens",
    ]);
    expect(await handler.capabilities?.("corp-o4", connection)).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it("reads the deployment of a model from the parameters, else the model's own name", () => {
    expect(deploymentOf("gpt-4.1", { "deployments.gpt-4.1": "corp" })).toBe("corp");
    expect(deploymentOf("gpt-4.1", { "deployments.o3": "corp" })).toBe("gpt-4.1");
    expect(deploymentOf("gpt-4.1", undefined)).toBe("gpt-4.1");
  });
});

describe("#1618 AC3: AzureOpenAIEmbeddingsDriver", () => {
  it("is an embeddings driver of its dialect, its limits and models kept", async () => {
    const driver = AzureOpenAIEmbeddingsDriver({
      endpoint: "https://x.test",
      auth: AzureAuth.apiKey(secret("K")),
      maxBatchSize: 16,
      knownModels: ["text-embedding-3-small"],
    });
    const { connection } = fakeConnection([]);
    const handler = driverHandlerOf(driver);

    expect(driver.kind).toBe(ModelKind.Embeddings);
    expect(driver.dialect).toBe("azure-openai-embeddings");
    expect(driver.requestFields).toEqual({
      mode: "deployments",
      apiVersion: "2025-04-01-preview",
      auth: "api-key",
      maxBatchSize: 16,
    });
    expect(driver.knownModels).toEqual(["text-embedding-3-small"]);
    expect(await handler.capabilities?.("text-embedding-3-small", connection)).toEqual({
      model: "text-embedding-3-small",
      inputs: ["text"],
    });
    expect(await handler.capabilities?.("other", connection)).toBeUndefined();
  });
});
