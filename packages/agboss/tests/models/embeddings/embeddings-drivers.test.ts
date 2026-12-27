/**
 * #1519: the three zero-SDK embeddings drivers on the wire — what each sends (URL, headers, body), what it
 * reads back (vectors in order, tokens, model version), what it refuses (a malformed answer, a vector of
 * another length) and that no failure names a secret. Every request is a scripted fetch: $0, no network.
 */
import { seconds } from "../../../src/units/index.js";
import { describe, expect, it } from "vitest";
import {
  ENV,
  GeminiEmbeddingsProvider,
  OllamaEmbeddingsProvider,
  OpenAiEmbeddingsProvider,
  RetryingEmbeddingsProvider,
  TOKEN_URL,
  VertexEmbeddingsProvider,
  gatewayOver,
  json,
  openAiAnswer,
  present,
  scripted,
  token,
} from "./embeddings.fixture.js";
import { InstantClock } from "../time.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import {
  GeminiEmbeddingsDriver,
  OpenAiCompatibleEmbeddingsDriver,
  VertexGeminiEmbeddingsDriver,
} from "../../../src/models/embeddings/embeddings-drivers.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import { secret } from "../../../src/environments/secret.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { driverHandlerOf } from "../../../src/models/model-driver.js";
import { EmbeddingsApiError } from "../../../src/models/embeddings/embedding-wire.js";

const spec = (modelProvider: string, model: string, texts: readonly string[], extra = {}) => ({
  caller: "embeddings:docs",
  model,
  modelProvider,
  texts,
  ...extra,
});

describe("#1519: OpenAiCompatibleEmbeddingsDriver", () => {
  it("posts the texts to {baseUrl}/embeddings with the key as a bearer, and reads the vectors by index", async () => {
    const stub = scripted([
      json({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
        model: "text-embedding-3-small-v2",
        usage: { prompt_tokens: 7, total_tokens: 7 },
      }),
    ]);
    const gateway = gatewayOver([OpenAiEmbeddingsProvider], stub.fetch);
    const outcome = await present(gateway.embed)(
      spec("openai-embeddings-provider", "text-embedding-3-small", ["a", "b"], { dimensions: 2 }),
    );

    const [seen] = stub.seen;
    expect(seen?.url).toBe("https://embeddings.test/v1/embeddings");
    expect(seen?.headers.authorization).toBe(`Bearer ${ENV.EMBEDDINGS_API_KEY}`);
    expect(seen?.body).toStrictEqual({
      model: "text-embedding-3-small",
      input: ["a", "b"],
      encoding_format: "float",
      dimensions: 2,
    });
    expect(outcome.vectors.map((vector) => [...vector])).toStrictEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(outcome.modelVersion).toBe("text-embedding-3-small-v2");
    expect(outcome.usage).toMatchObject({
      caller: "embeddings:docs",
      model: "text-embedding-3-small",
      provider: "openai-embeddings-provider",
      inputTokens: 7,
      outputTokens: 0,
      costUsd: (7 * 0.02) / 1_000_000,
      costSource: "price-table",
    });
  });

  it("a server with no key gets no authorization header; one with no usage is billed an estimate", async () => {
    const stub = scripted([json({ data: [{ embedding: [1, 2, 3] }] })]);
    const gateway = gatewayOver([OllamaEmbeddingsProvider], stub.fetch);
    const outcome = await present(gateway.embed)(
      spec("ollama-embeddings-provider", "nomic-embed-text", ["héllo"]),
    );

    expect(stub.seen[0]?.headers.authorization).toBeUndefined();
    expect(stub.seen[0]?.url).toBe("http://localhost:11434/v1/embeddings");
    // "héllo" is 6 UTF-8 bytes: 2 tokens at one per three bytes, an estimate; no price: 0 USD, the tokens kept
    expect(outcome.usage).toMatchObject({ inputTokens: 2, costUsd: 0, costSource: "estimated" });
  });

  it("refuses indexes that are not 0 to n - 1, a vector of another length, and a value that is no number", async () => {
    const answers = [
      json({
        data: [
          { index: 0, embedding: [1] },
          { index: 0, embedding: [2] },
        ],
      }),
      json({
        data: [
          { index: 0, embedding: [1, 2] },
          { index: 1, embedding: [1] },
        ],
      }),
      json({ data: [{ index: 0, embedding: [1, "x"] }] }),
      json({ data: [] }),
      new Response("not json", { status: 200 }),
    ];
    for (const answer of answers) {
      const gateway = gatewayOver([OpenAiEmbeddingsProvider], scripted([answer]).fetch);
      const texts = answer === answers[2] ? ["a"] : ["a", "b"];
      await expect(
        present(gateway.embed)(spec("openai-embeddings-provider", "text-embedding-3-small", texts)),
      ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
    }
  });

  it("a vector of another length than the dimensions asked is refused", async () => {
    const gateway = gatewayOver(
      [OpenAiEmbeddingsProvider],
      scripted([openAiAnswer([[1, 2, 3]], 1)]).fetch,
    );
    await expect(
      present(gateway.embed)(
        spec("openai-embeddings-provider", "text-embedding-3-small", ["a"], { dimensions: 4 }),
      ),
    ).rejects.toThrow(/3 dimensions for text 0 where 4 were asked/);
  });

  it("a refused call names its status and the API's message, never the key nor the texts", async () => {
    const stub = scripted([json({ error: { message: "Incorrect API key provided" } }, 401)]);
    const gateway = gatewayOver([OpenAiEmbeddingsProvider], stub.fetch);
    const failure = await present(gateway.embed)(
      spec("openai-embeddings-provider", "text-embedding-3-small", ["secret text"]),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(EmbeddingsApiError);
    expect(failure).toMatchObject({ status: 401, code: "invalid_api_key" });
    const shown = JSON.stringify([String(failure), (failure as Error).message]);
    expect(shown).not.toContain(ENV.EMBEDDINGS_API_KEY);
    expect(shown).not.toContain("secret text");
  });

  it("a 429 is retried after its Retry-After on the runtime clock, then answered", async () => {
    const clock = new InstantClock(seconds(30));
    const stub = scripted([
      json({ error: { message: "slow down" } }, 429, { "retry-after": "2" }),
      openAiAnswer([[1]], 1),
    ]);
    const gateway = gatewayOver([RetryingEmbeddingsProvider], stub.fetch, clock);
    const outcome = await present(gateway.embed)(
      spec("retrying-embeddings-provider", "text-embedding-3-small", ["a"]),
    );

    expect(stub.seen).toHaveLength(2);
    expect(clock.waits).toContain(2000);
    expect([...present(outcome.vectors[0])]).toStrictEqual([1]);
  });
});

describe("#1519: GeminiEmbeddingsDriver (AI Studio)", () => {
  it("posts batchEmbedContents with the key in x-goog-api-key, the task type and the dimensions", async () => {
    const stub = scripted([json({ embeddings: [{ values: [0.5, 0.5] }, { values: [1, 0] }] })]);
    const gateway = gatewayOver([GeminiEmbeddingsProvider], stub.fetch);
    const outcome = await present(gateway.embed)(
      spec("gemini-embeddings-provider", "gemini-embedding-001", ["q", "abcdef"], {
        dimensions: 2,
        taskType: "query",
      }),
    );

    const [seen] = stub.seen;
    expect(seen?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",
    );
    expect(seen?.headers["x-goog-api-key"]).toBe(ENV.GEMINI_API_KEY);
    expect(seen?.body).toStrictEqual({
      requests: ["q", "abcdef"].map((text) => ({
        model: "models/gemini-embedding-001",
        content: { parts: [{ text }] },
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: 2,
      })),
    });
    // no usage reported: 1 + 2 tokens at one per three bytes
    expect(outcome.usage).toMatchObject({ inputTokens: 3, costUsd: (3 * 0.15) / 1_000_000 });
  });

  it("reads the prompt tokens when the answer reports them; a document is RETRIEVAL_DOCUMENT", async () => {
    const stub = scripted([
      json({ embeddings: [{ values: [1] }], usageMetadata: { promptTokenCount: 42 } }),
    ]);
    const gateway = gatewayOver([GeminiEmbeddingsProvider], stub.fetch);
    const outcome = await present(gateway.embed)(
      spec("gemini-embeddings-provider", "gemini-embedding-001", ["d"], { taskType: "document" }),
    );

    expect(stub.seen[0]?.body).toMatchObject({ requests: [{ taskType: "RETRIEVAL_DOCUMENT" }] });
    expect(outcome.usage.inputTokens).toBe(42);
  });
});

describe("#1519: VertexGeminiEmbeddingsDriver", () => {
  it("exchanges the service-account key for a token, then posts predict with autoTruncate off and sums token_count", async () => {
    const stub = scripted((url) =>
      url === TOKEN_URL
        ? token("vertex-token")
        : json({
            predictions: [
              { embeddings: { values: [1, 0], statistics: { token_count: 4, truncated: false } } },
              { embeddings: { values: [0, 1], statistics: { token_count: 6, truncated: false } } },
            ],
          }),
    );
    const gateway = gatewayOver([VertexEmbeddingsProvider], stub.fetch);
    const outcome = await present(gateway.embed)(
      spec("vertex-embeddings-provider", "text-embedding-005", ["a", "b"], {
        dimensions: 2,
        taskType: "document",
      }),
    );

    const predict = present(stub.seen.find((seen) => seen.url !== TOKEN_URL));
    expect(predict.url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/publishers/google/models/text-embedding-005:predict",
    );
    expect(predict.headers.authorization).toBe("Bearer vertex-token");
    expect(predict.body).toStrictEqual({
      instances: [
        { content: "a", task_type: "RETRIEVAL_DOCUMENT" },
        { content: "b", task_type: "RETRIEVAL_DOCUMENT" },
      ],
      parameters: { autoTruncate: false, outputDimensionality: 2 },
    });
    expect(outcome.usage.inputTokens).toBe(10);
    expect(outcome.usage.costSource).toBe("price-table");
  });

  it("a prediction with no token_count is estimated, the others read", async () => {
    const stub = scripted((url) =>
      url === TOKEN_URL
        ? token()
        : json({
            predictions: [
              { embeddings: { values: [1], statistics: { token_count: 5 } } },
              { embeddings: { values: [1] } },
            ],
          }),
    );
    const gateway = gatewayOver([VertexEmbeddingsProvider], stub.fetch);
    const outcome = await present(gateway.embed)(
      spec("vertex-embeddings-provider", "text-embedding-005", ["a", "abcdefg"]),
    );

    expect(outcome.usage.inputTokens).toBe(5 + 3);
    expect(outcome.usage.costSource).toBe("estimated");
  });

  it("refuses a Vertex prediction whose vector length differs from dimensions, naming the vertex dialect", async () => {
    const stub = scripted((url) =>
      url === TOKEN_URL
        ? token("vertex-token")
        : json({
            predictions: [{ embeddings: { values: [1, 2, 3], statistics: { token_count: 1 } } }],
          }),
    );
    const gateway = gatewayOver([VertexEmbeddingsProvider], stub.fetch);
    await expect(
      present(gateway.embed)(
        spec("vertex-embeddings-provider", "text-embedding-005", ["a"], { dimensions: 4 }),
      ),
    ).rejects.toThrow(/vertex-gemini-embeddings.*3 dimensions for text 0 where 4 were asked/);
  });

  it("forwards connection headers through the shared GeminiTransport", async () => {
    const stub = scripted([
      json({ embeddings: [{ values: [1] }], usageMetadata: { promptTokenCount: 2 } }),
    ]);
    const handler = driverHandlerOf(
      GeminiEmbeddingsDriver({ apiKey: secret("G"), baseUrl: "https://g.test" }),
    );
    await handler.embed?.({
      model: "gemini-embedding-001",
      texts: ["a"],
      connection: {
        provider: "p",
        baseUrl: "https://g.test",
        apiKey: "k",
        headers: { "x-custom-emb": "rotated-value" },
        fetch: stub.fetch,
        send: stub.fetch,
      },
    });

    expect(stub.seen[0]?.headers["x-custom-emb"]).toBe("rotated-value");
  });
});

describe("#1519: the drivers' factories", () => {
  it("each is an embeddings driver of its dialect; a stray key is recorded for [decorator.unknown-option]", () => {
    const openAi = OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://x.test/v1" });
    const gemini = GeminiEmbeddingsDriver({ apiKey: secret("K"), knownModels: ["m"] });
    const vertex = VertexGeminiEmbeddingsDriver({
      project: "p",
      location: "global",
      credentials: secret("C"),
    });
    expect([openAi.kind, gemini.kind, vertex.kind]).toStrictEqual([
      ModelKind.Embeddings,
      ModelKind.Embeddings,
      ModelKind.Embeddings,
    ]);
    expect([openAi.dialect, gemini.dialect, vertex.dialect]).toStrictEqual([
      "openai-compatible-embeddings",
      "gemini-embeddings",
      "vertex-gemini-embeddings",
    ]);
    expect(gemini.knownModels).toStrictEqual(["m"]);
    expect(vertex.describes).toBe("vertex-gemini-embeddings p/global");
    const stray = OpenAiCompatibleEmbeddingsDriver({
      baseUrl: "https://x.test/v1",
      ...({ baseURL: "typo" } as object),
    });
    expect(recordedOptionsOf(stray)[0]?.unknown.map((one) => one.key)).toStrictEqual(["baseURL"]);
  });

  it.each([0, -1, 1.5, 2049, Number.NaN])(
    "maxBatchSize %s is refused where the driver is made",
    (size) => {
      expect(() =>
        OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://x.test/v1", maxBatchSize: size }),
      ).toThrow(/maxBatchSize is not a whole number from 1 to 2048/);
    },
  );

  it("capabilities: any model without knownModels, only the listed ones with them", async () => {
    const handler = driverHandlerOf(
      OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://x.test/v1", knownModels: ["a"] }),
    );
    const connection = {
      provider: "p",
      baseUrl: "https://x.test/v1",
      apiKey: undefined,
      fetch,
      send: fetch,
    };
    await expect(handler.capabilities?.("a", connection)).resolves.toStrictEqual({
      model: "a",
      inputs: ["text"],
    });
    await expect(handler.capabilities?.("b", connection)).resolves.toBeUndefined();
  });

  it("an empty batch sends nothing and returns no vector", async () => {
    const stub = scripted([openAiAnswer([[1]], 1)]);
    const handler = driverHandlerOf(
      OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://x.test" }),
    );
    const connection = {
      provider: "p",
      baseUrl: "https://x.test",
      apiKey: undefined,
      fetch: stub.fetch,
      send: stub.fetch,
    };
    await expect(handler.embed?.({ model: "m", texts: [], connection })).resolves.toStrictEqual({
      vectors: [],
      inputTokens: 0,
    });
    expect(stub.seen).toHaveLength(0);
  });
});
