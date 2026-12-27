/**
 * #1618 AC3: `AzureOpenAIEmbeddingsDriver` in the `deployments`, `v1` and `foundry` modes — batches of the
 * driver's size, the deployment (or the model) named as the mode asks, an api key or an Entra bearer, exact
 * tokens billed under `@Budget`, a vector of the wrong length failing closed.
 */
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { LiveEmbeddings, embeddingServiceOf } from "../../../src/components/embeddings.js";
import { secret } from "../../../src/environments/secret.js";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { createProviderGateway } from "../../../src/llm/gateway.js";
import { AzureOpenAIEmbeddingsDriver } from "../../../src/models/azure/azure-drivers.js";
import { AzureError } from "../../../src/models/azure/azure-errors.js";
import { ModelCost } from "../../../src/models/cost.js";
import { ModelProvider } from "../../../src/models/index.js";
import type { ModelProviderType } from "../../../src/models/model-provider.decorator.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelPricingOf } from "../../../src/models/workflow-models.js";
import { seconds, usd } from "../../../src/units/index.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { inStepFrame } from "../embeddings/embeddings.fixture.js";
import { instanceCalls } from "../gateway.js";
import { json } from "../gemini/gemini.fixture.js";

const ENV = {
  AZURE_OPENAI_KEY: "azure-key-123",
  AZURE_CLIENT_ID: "client-1",
  AZURE_TENANT_ID: "tenant-1",
  AZURE_CLIENT_SECRET: "client-secret",
  AZURE_DEPLOYMENT: "corp-embed",
};
const PRICES = {
  "text-embedding-3-small": { inputPerMillion: usd(0.02), outputPerMillion: usd(0) },
};

const common = { timeout: seconds(30), cost: ModelCost.fromPrices(PRICES) };

@ModelProvider({
  ...common,
  name: "azure-embeddings-provider",
  description: "Azure OpenAI embeddings, deployments mode, an api key",
  driver: AzureOpenAIEmbeddingsDriver({
    endpoint: "https://res.openai.azure.com",
    auth: AzureAuth.apiKey(secret("AZURE_OPENAI_KEY")),
    maxBatchSize: 2,
  }),
})
class DeploymentsProvider {}

@ModelProvider({
  ...common,
  name: "azure-v1-embeddings-provider",
  description: "Azure OpenAI embeddings, v1 mode, a mapped deployment",
  driver: AzureOpenAIEmbeddingsDriver({
    endpoint: "https://res.openai.azure.com/",
    mode: "v1",
    auth: AzureAuth.apiKey(secret("AZURE_OPENAI_KEY")),
    deployments: { "text-embedding-3-small": "corp-embed-small" },
  }),
})
class V1Provider {}

@ModelProvider({
  ...common,
  name: "azure-foundry-embeddings-provider",
  description: "Foundry embeddings on Entra",
  driver: AzureOpenAIEmbeddingsDriver({
    endpoint: "https://res.services.ai.azure.com",
    mode: "foundry",
    apiVersion: "2024-05-01-preview",
    auth: AzureAuth.entraId({
      clientId: "client-1",
      tenantId: "tenant-1",
      clientSecret: secret("AZURE_CLIENT_SECRET"),
    }),
  }),
})
class FoundryProvider {}

interface Seen {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

/** A server that answers an embeddings request with a vector per input and `tokens` tokens in all, and the token endpoint. */
function server(vectorLength = 3, tokens = (input: readonly string[]) => input.length * 2) {
  const seen: Seen[] = [];
  const fetch: ProviderFetch = (url, init) => {
    const text = url instanceof Request ? url.url : url.toString();
    if (text.includes("login.microsoftonline.com"))
      return Promise.resolve(json({ access_token: "entra-token", expires_in: 3600 }));
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    seen.push({
      url: text,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body,
    });
    const input = body.input as string[];
    return Promise.resolve(
      json({
        object: "list",
        data: input.map((_, index) => ({
          index,
          embedding: Array.from({ length: vectorLength }, () => 0.25),
        })),
        model: "text-embedding-3-small",
        usage: { prompt_tokens: tokens(input), total_tokens: tokens(input) },
      }),
    );
  };
  return { fetch, seen };
}

function embeddingsOver(
  providers: readonly ModelProviderType[],
  send: ProviderFetch,
): LiveEmbeddings {
  const directory = ModelProviderDirectory.of(providers);
  const gateway = createProviderGateway(directory, { env: ENV, calls: instanceCalls(), send });
  const service = embeddingServiceOf(providers, gateway, modelPricingOf(directory));
  if (service === undefined) throw new Error("the gateway embeds");
  return new LiveEmbeddings("docs-rag", service);
}

describe("#1618 AC3: the modes", () => {
  it("deployments: batches of the driver's size to /openai/deployments/{model}/embeddings, the key as api-key, tokens exact", async () => {
    const stub = server();

    const run = await inStepFrame(() =>
      embeddingsOver([DeploymentsProvider], stub.fetch).embed(
        "text-embedding-3-small",
        ["a", "b", "c", "d", "e"],
        {
          dimensions: 3,
        },
      ),
    );

    expect(stub.seen.map((request) => (request.body.input as string[]).length)).toEqual([2, 2, 1]);
    expect(stub.seen[0]?.url).toBe(
      "https://res.openai.azure.com/openai/deployments/text-embedding-3-small/embeddings?api-version=2025-04-01-preview",
    );
    expect(stub.seen[0]?.headers["api-key"]).toBe("azure-key-123");
    expect(stub.seen[0]?.body).toEqual({
      input: ["a", "b"],
      encoding_format: "float",
      dimensions: 3,
    });
    expect(run.usage.map((record) => record.inputTokens)).toEqual([4, 4, 2]);
    expect(run.value.tokens).toBe(10);
    expect(run.value.costUsd).toBeCloseTo((10 * 0.02) / 1_000_000, 15);
  });

  it("v1: /openai/v1/embeddings with the mapped deployment as the body's model, and no api-version", async () => {
    const stub = server();

    await inStepFrame(() =>
      embeddingsOver([V1Provider], stub.fetch).embed("text-embedding-3-small", ["a"]),
    );

    expect(stub.seen[0]?.url).toBe("https://res.openai.azure.com/openai/v1/embeddings");
    expect(stub.seen[0]?.body.model).toBe("corp-embed-small");
  });

  it("foundry on Entra: /models/embeddings?api-version=… with the bearer of a token exchanged once", async () => {
    const stub = server();

    await inStepFrame(() =>
      embeddingsOver([FoundryProvider], stub.fetch).embed("text-embedding-3-small", ["a", "b"]),
    );

    expect(stub.seen[0]?.url).toBe(
      "https://res.services.ai.azure.com/models/embeddings?api-version=2024-05-01-preview",
    );
    expect(stub.seen[0]?.headers.authorization).toBe("Bearer entra-token");
    expect(stub.seen[0]?.headers["api-key"]).toBeUndefined();
    expect(stub.seen[0]?.body.model).toBe("text-embedding-3-small");
  });
});

describe("#1618 AC3: failing closed", () => {
  it("a vector of another length than asked is refused (a deployment that answers another dimension)", async () => {
    const stub = server(4, () => 17);
    const usage: UsageRecord[] = [];

    await expect(
      inStepFrame(
        () =>
          embeddingsOver([DeploymentsProvider], stub.fetch).embed("text-embedding-3-small", ["a"], {
            dimensions: 1536,
          }),
        { report: (record) => usage.push(record) },
      ),
    ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
    expect(usage.map((record) => record.inputTokens)).toEqual([17]);
  });

  it("an answer that is no JSON still bills the request that was answered", async () => {
    const fetch: ProviderFetch = () => Promise.resolve(new Response("not json", { status: 200 }));
    const usage: UsageRecord[] = [];

    await expect(
      inStepFrame(
        () => embeddingsOver([DeploymentsProvider], fetch).embed("text-embedding-3-small", ["a"]),
        { report: (record) => usage.push(record) },
      ),
    ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.inputTokens).toBeGreaterThan(0);
  });

  it("vectors of different lengths in one answer are refused", async () => {
    const fetch: ProviderFetch = () =>
      Promise.resolve(
        json({
          data: [
            { index: 0, embedding: [1, 2] },
            { index: 1, embedding: [1, 2, 3] },
          ],
          usage: { prompt_tokens: 2 },
        }),
      );

    await expect(
      inStepFrame(() =>
        embeddingsOver([DeploymentsProvider], fetch).embed("text-embedding-3-small", ["a", "b"]),
      ),
    ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
  });

  it("a text the service refuses as too long fails the call, naming Azure's own message", async () => {
    const fetch: ProviderFetch = () =>
      Promise.resolve(
        json({ error: { code: "context_length_exceeded", message: "too long" } }, 400),
      );

    const failure = await inStepFrame(() =>
      embeddingsOver([DeploymentsProvider], fetch).embed("text-embedding-3-small", ["a"]),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ModelCallError);
    expect(failure).toMatchObject({
      code: "model.unsupported-input",
      kind: "text",
      model: "text-embedding-3-small",
    });
    expect((failure as ModelCallError).provider).toBe("azure-embeddings-provider");
    expect((failure as Error).message).toContain("azure-openai-embeddings: a text is longer");
    expect((failure as Error).message).toContain("none is cut");
    expect((failure as Error).cause).toBeInstanceOf(AzureError);
  });

  it("another 400 stays Azure's own error, with its status and code", async () => {
    const fetch: ProviderFetch = () =>
      Promise.resolve(json({ error: { code: "invalid_request", message: "bad input" } }, 400));

    const failure = await inStepFrame(() =>
      embeddingsOver([DeploymentsProvider], fetch).embed("text-embedding-3-small", ["a"]),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AzureError);
    expect(failure).toMatchObject({ status: 400, code: "invalid_request" });
  });

  it("the worst case of each request is checked against the budget before it is sent", async () => {
    const stub = server();
    let asked = 0;

    const failure = await inStepFrame(
      () =>
        embeddingsOver([DeploymentsProvider], stub.fetch).embed("text-embedding-3-small", [
          "a",
          "b",
          "c",
          "d",
        ]),
      {
        breachIf: () => {
          asked += 1;
          return asked === 2 ? (new Error("budget") as never) : undefined;
        },
      },
    ).catch((error: unknown) => error);

    expect((failure as Error).message).toBe("budget");
    expect(stub.seen).toHaveLength(1);
  });
});
