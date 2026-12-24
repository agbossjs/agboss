/**
 * #1619 AC2: a rotated secret reaches the wire through every driver. The gateway keeps one chat model per settings for the
 * life of the application, so a driver that kept the key (or a header) its model was made with would send the old one until
 * a restart. Each case makes one model, rotates the store's value, and reads what the next request carried.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth, AzureAuth } from "../../src/cloud/auth-descriptors.js";
import { processEnvWith } from "../../src/environments/overrides.js";
import { liveSecret, secret, type Secret } from "../../src/environments/secret.js";
import { HumanMessage } from "../../src/langchain-adapter/index.js";
import { AzureOpenAIDriver } from "../../src/models/azure/azure-drivers.js";
import {
  BedrockDriver,
  BedrockEmbeddingsDriver,
} from "../../src/models/bedrock/bedrock-drivers.js";
import { connectionOf } from "../../src/models/connections.js";
import type { ProviderConnection } from "../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../src/models/index.js";
import { driverHandlerOf, type ModelDriver } from "../../src/models/model-driver.js";
import { GeminiEmbeddingsDriver } from "../../src/models/embeddings/embeddings-drivers.js";
import { GeminiDriver, VertexGeminiDriver } from "../../src/models/gemini/gemini-drivers.js";
import {
  AnthropicDriver,
  OpenAiCompatibleDriver,
  OpenRouterDriver,
} from "../../src/models/model-drivers.js";
import {
  modelProviderOf,
  type KeptModelProviderOptions,
} from "../../src/models/model-provider.decorator.js";
import { MODEL as BEDROCK_MODEL } from "./bedrock/bedrock.fixture.js";
import { serviceAccountJson, StudioProvider, TOKEN_URL } from "./gemini/gemini.fixture.js";

const key = secret("LIVE_KEY");
const other = secret("LIVE_OTHER");

interface Wire {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

/** A driver's connection over two rotating secrets, and what it sent; a token endpoint answers a token, a model a 500. */
function wired(driver: ModelDriver, values: { key: string; other: string }) {
  const sent: Wire[] = [];
  const live = new Map<unknown, Secret>([
    [key, liveSecret("key", () => values.key)],
    [other, liveSecret("other", () => values.other)],
  ]);
  let tokens = 0;
  const connection = connectionOf(
    {
      ...modelProviderOf(StudioProvider),
      driver,
      retryPolicy: undefined,
    } as KeptModelProviderOptions,
    {
      env: processEnvWith({}, [], live),
      requireKeys: true,
      send: (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const { body } = init ?? {};
        const text = typeof body === "string" ? body : "";
        sent.push({ url, headers: new Headers(init?.headers), body: text });
        if (!url.includes("/token")) return Promise.resolve(new Response("{}", { status: 401 }));
        tokens += 1;
        return Promise.resolve(
          Response.json({ access_token: `token-${String(tokens)}`, expires_in: 3600 }),
        );
      },
    },
  );
  return { connection, sent };
}

/** The one chat model of an application's life, called: its failure is of no interest here, only what it sent. */
function chatOf(driver: ModelDriver, connection: ProviderConnection, model: string) {
  const chat = driverHandlerOf(driver).chat?.({
    settings: { model, temperature: 0, maxTokens: 10 },
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    connection,
  });
  return async (): Promise<void> => {
    await expect(chat?.invoke([new HumanMessage("hi")])).rejects.toThrow();
  };
}

const headers = { "x-team": other };
const cases = [
  {
    name: "OpenAiCompatibleDriver",
    driver: OpenAiCompatibleDriver({ baseUrl: "https://llm.test/v1", apiKey: key, headers }),
    carries: "authorization",
  },
  {
    name: "OpenRouterDriver",
    driver: OpenRouterDriver({ apiKey: key, headers }),
    carries: "authorization",
  },
  {
    name: "AnthropicDriver",
    driver: AnthropicDriver({ apiKey: key, headers }),
    carries: "x-api-key",
  },
  {
    name: "GeminiDriver",
    driver: GeminiDriver({ apiKey: key, headers }),
    carries: "x-goog-api-key",
  },
  {
    name: "AzureOpenAIDriver with a key",
    driver: AzureOpenAIDriver({
      endpoint: "https://res.openai.azure.com",
      auth: AzureAuth.apiKey(key),
      headers,
    }),
    carries: "api-key",
  },
  {
    name: "BedrockDriver with keys",
    driver: BedrockDriver({
      region: "us-east-1",
      auth: AwsAuth.credentials({ accessKeyId: key, secretAccessKey: other }),
      headers,
    }),
    carries: "authorization",
    model: BEDROCK_MODEL,
  },
];

describe("#1619: one model of the application's life sends the rotated secret", () => {
  it.each(cases)("$name: its key and its header secret", async ({ driver, carries, model }) => {
    const values = { key: "first-key", other: "first-team" };
    const { connection, sent } = wired(driver, values);
    const call = chatOf(driver, connection, model ?? "gpt-4.1");

    await call();
    values.key = "second-key";
    values.other = "second-team";
    await call();

    const [first, second] = [sent[0], sent.at(-1)];
    expect(first?.headers.get(carries)).toContain("first-key");
    expect(first?.headers.get("x-team")).toBe("first-team");
    expect(second?.headers.get(carries)).toContain("second-key");
    expect(second?.headers.get(carries)).not.toContain("first-key");
    expect(second?.headers.get("x-team")).toBe("second-team");
  });

  it("BedrockEmbeddingsDriver signs with the rotated keys", async () => {
    const values = { key: "FIRSTKEY", other: "s1" };
    const driver = BedrockEmbeddingsDriver({
      region: "us-east-1",
      auth: AwsAuth.credentials({ accessKeyId: key, secretAccessKey: other }),
    });
    const { connection, sent } = wired(driver, values);
    const handler = driverHandlerOf(driver);
    const embed = () =>
      handler.embed?.({
        model: "amazon.titan-embed-text-v2:0",
        texts: ["a"],
        connection,
      });
    await expect(embed()).rejects.toThrow();
    values.key = "SECONDKEY";
    await expect(embed()).rejects.toThrow();
    expect(sent.at(-1)?.headers.get("authorization")).toContain("Credential=SECONDKEY/");
  });

  it("GeminiEmbeddingsDriver sends the rotated header secret", async () => {
    const values = { key: "k1", other: "t1" };
    const driver = GeminiEmbeddingsDriver({ apiKey: key, headers });
    const { connection, sent } = wired(driver, values);
    const handler = driverHandlerOf(driver);
    const embed = () =>
      handler.embed?.({ model: "gemini-embedding-001", texts: ["a"], connection });
    await expect(embed()).rejects.toThrow();
    values.other = "t2";
    await expect(embed()).rejects.toThrow();
    expect(sent.at(-1)?.headers.get("x-team")).toBe("t2");
  });

  it("VertexGeminiDriver exchanges the rotated service-account key for a new token", async () => {
    const values = { key: serviceAccountJson({ private_key_id: "first-id" }), other: "" };
    const driver = VertexGeminiDriver({
      project: "p",
      location: "us-central1",
      credentials: key,
      tokenUrl: TOKEN_URL,
    });
    const { connection, sent } = wired(driver, values);
    const call = chatOf(driver, connection, "gemini-2.5-flash");
    const keyIds = (): unknown[] =>
      sent
        .filter((one) => one.url === TOKEN_URL)
        .map((one) => {
          const [head = ""] = (new URLSearchParams(one.body).get("assertion") ?? "").split(".");
          return (JSON.parse(Buffer.from(head, "base64url").toString()) as { kid: unknown }).kid;
        });

    await call();
    expect(new Set(keyIds())).toEqual(new Set(["first-id"]));
    values.key = serviceAccountJson({ private_key_id: "second-id" });
    await call();

    expect(keyIds().at(-1)).toBe("second-id");
  });

  it("an Entra client secret is read at each exchange", async () => {
    const values = { key: "first-secret", other: "" };
    const driver = AzureOpenAIDriver({
      endpoint: "https://res.openai.azure.com",
      auth: AzureAuth.entraId({ tenantId: "t", clientId: "c", clientSecret: key }),
    });
    const { connection, sent } = wired(driver, values);
    const call = chatOf(driver, connection, "gpt-4.1");
    const secrets = (): (string | null)[] =>
      sent
        .filter((one) => one.url.includes("/token"))
        .map((one) => new URLSearchParams(one.body).get("client_secret"));

    await call();
    values.key = "second-secret";
    await call();

    expect(secrets()[0]).toBe("first-secret");
    expect(secrets().at(-1)).toBe("second-secret");
  });
});

describe("#1619: no secret in an error", () => {
  const bad = "sk-live\nBROKEN";

  it.each(cases)("$name: a key no header can carry is refused without quoting it", async (one) => {
    const { connection } = wired(one.driver, { key: bad, other: "team" });
    const failure = await Promise.resolve()
      .then(() =>
        driverHandlerOf(one.driver)
          .chat?.({
            settings: { model: one.model ?? "gpt-4.1", temperature: 0, maxTokens: 10 },
            reasoning: Reasoning.off(),
            promptCaching: PromptCaching.off(),
            connection,
          })
          .invoke([new HumanMessage("hi")]),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(Error);
    for (let error = failure; error instanceof Error; error = error.cause) {
      expect(error.message + String(error.stack)).not.toContain("sk-live");
      expect(error.message + String(error.stack)).not.toContain("BROKEN");
    }
  });
});
