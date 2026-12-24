/**
 * #1519: the embeddings wire in detail — every refusal says exactly what was wrong, a reported token count is
 * read only when it is a whole number from 0, an index order that is not 0 to n − 1 is refused whatever way it
 * is wrong, and each driver puts on the wire exactly what was asked and nothing else.
 */
import { seconds } from "../../../src/units/index.js";
import { describe, expect, it } from "vitest";
import {
  EmbeddingsApiError,
  answerOf,
  checkedVectors,
  embeddingsErrorOf,
  estimatedTokensOf,
  tokenCountOf,
  vectorOf,
} from "../../../src/models/embeddings/embedding-wire.js";
import { GcpAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/secret.js";
import { EmbeddingsHandler } from "../../../src/models/embeddings/embeddings-handler.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { InstantClock } from "../time.js";
import { TOKEN_URL, json, present, scripted, token } from "./embeddings.fixture.js";
import { serviceAccountJson } from "../gemini/gemini.fixture.js";

/** Vertex AI with a service-account key, as `credentials` of the driver is. */
const KEY_AUTH = GcpAuth.serviceAccount(secret("KEY"));

const failureOf = async (work: Promise<unknown>): Promise<Error> => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof Error)) throw new Error("the work was expected to fail");
  return error;
};

describe("#1519: the wire's readers", () => {
  it("a failed answer: its status, its message cut at 400, the key's refusal named only on a 401", async () => {
    const long = "x".repeat(500);
    const refused = await embeddingsErrorOf(json({ error: { message: "bad key" } }, 401));
    expect(refused).toBeInstanceOf(EmbeddingsApiError);
    expect([refused.name, refused.message, refused.status, refused.code]).toStrictEqual([
      "EmbeddingsApiError",
      "embeddings API: HTTP 401: bad key",
      401,
      "invalid_api_key",
    ]);
    const cut = await embeddingsErrorOf(json({ error: { message: long } }, 500));
    expect([cut.message, cut.code]).toStrictEqual([
      `embeddings API: HTTP 500: ${"x".repeat(400)}`,
      undefined,
    ]);
    expect((await embeddingsErrorOf(json({ error: "plain text error" }, 400))).message).toBe(
      "embeddings API: HTTP 400: plain text error",
    );
    for (const body of [{ error: { message: 7 } }, { other: 1 }, "not json"])
      expect(
        (await embeddingsErrorOf(new Response(JSON.stringify(body), { status: 503 }))).message,
      ).toBe("embeddings API: HTTP 503: the answer carries no error message");
  });

  it("an answer that is no JSON names its dialect", async () => {
    await expect(answerOf(new Response("<html>"), "d")).rejects.toThrow(
      "d: the embeddings API sent an answer that is no JSON",
    );
    expect(await answerOf(new Response('{"a":1}'), "d")).toStrictEqual({ a: 1 });
  });

  it("a vector is a non-empty list of finite numbers", () => {
    expect([...vectorOf([0.5, -1], "d", 0)]).toStrictEqual([0.5, -1]);
    expect(() => vectorOf([], "d", 3)).toThrow("d: the embeddings API sent no vector for text 3");
    expect(() => vectorOf({ length: 2 }, "d", 1)).toThrow(
      "d: the embeddings API sent no vector for text 1",
    );
    for (const bad of ["1", Number.NaN, Number.POSITIVE_INFINITY, null])
      expect(() => vectorOf([1, bad], "d", 2)).toThrow(
        "d: the embeddings API sent a value of the vector of text 2 that is no number",
      );
  });

  it("the vectors: one per text, all of the length asked or of the first's", () => {
    const v = (length: number) => new Float32Array(length);
    expect(checkedVectors([v(2), v(2)], { texts: 2 }, "d")).toHaveLength(2);
    expect(() => checkedVectors([v(2)], { texts: 2 }, "d")).toThrow(
      "d: the embeddings API sent 1 vectors for 2 texts",
    );
    expect(() => checkedVectors([v(2), v(3)], { texts: 2 }, "d")).toThrow(
      "d: the embeddings API sent a vector of 3 dimensions for text 1 where 2 were asked",
    );
    expect(() => checkedVectors([v(2), v(2)], { texts: 2, dimensions: 4 }, "d")).toThrow(
      "d: the embeddings API sent a vector of 2 dimensions for text 0 where 4 were asked",
    );
    expect(checkedVectors([], { texts: 0 }, "d")).toStrictEqual([]);
  });

  it("a token count is a whole number from 0; the estimate is a token per three bytes, rounded up per text", () => {
    expect([0, 7].map(tokenCountOf)).toStrictEqual([0, 7]);
    expect(["7", 1.5, -1, Number.NaN, undefined].map(tokenCountOf)).toStrictEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(estimatedTokensOf(["a", "abcd", "é", ""])).toBe(1 + 2 + 1 + 0);
  });
});

/** A connection of a handler over a scripted fetch. */
const connectionOf = (
  fetch: ProviderConnection["fetch"],
  extra: Partial<ProviderConnection> = {},
): ProviderConnection => ({
  provider: "p",
  baseUrl: "https://e.test/v1/",
  apiKey: undefined,
  fetch,
  send: fetch,
  ...extra,
});

const openAi = (fields: Record<string, unknown> = {}) =>
  new EmbeddingsHandler("openai", fields, undefined);

describe("#1519: the OpenAI-compatible wire", () => {
  it("sends the request fields, the model, the texts and float encoding — no dimensions, signal or key unasked", async () => {
    const stub = scripted([json({ data: [{ embedding: [1] }] })]);
    await openAi({ truncate: "NONE" }).embed({
      model: "m",
      texts: ["a"],
      connection: connectionOf(stub.fetch, { headers: { "x-tenant": "t" } }),
    });
    const [seen] = stub.seen;
    expect(seen?.url).toBe("https://e.test/v1/embeddings");
    expect(seen?.method).toBe("POST");
    expect(seen?.headers).toStrictEqual({ "content-type": "application/json", "x-tenant": "t" });
    expect(seen?.body).toStrictEqual({
      truncate: "NONE",
      model: "m",
      input: ["a"],
      encoding_format: "float",
    });
    expect(seen?.hasSignal).toBe(false);
  });

  it("with a key, dimensions and a signal, sends each", async () => {
    const stub = scripted([json({ data: [{ embedding: [1, 2] }] })]);
    await openAi().embed({
      model: "m",
      texts: ["a"],
      dimensions: 2,
      signal: new AbortController().signal,
      connection: connectionOf(stub.fetch, { apiKey: "k" }),
    });
    expect(stub.seen[0]?.headers.authorization).toBe("Bearer k");
    expect(stub.seen[0]?.body).toMatchObject({ dimensions: 2 });
    expect(stub.seen[0]?.hasSignal).toBe(true);
  });

  it.each([
    ["an item with no index beside one with", [{ index: 0, embedding: [1] }, { embedding: [2] }]],
    [
      "a fractional index",
      [
        { index: 0.5, embedding: [1] },
        { index: 1, embedding: [2] },
      ],
    ],
    [
      "a negative index",
      [
        { index: -1, embedding: [1] },
        { index: 0, embedding: [2] },
      ],
    ],
    [
      "an index past the last",
      [
        { index: 0, embedding: [1] },
        { index: 2, embedding: [2] },
      ],
    ],
    [
      "an index twice",
      [
        { index: 1, embedding: [1] },
        { index: 1, embedding: [2] },
      ],
    ],
  ])("%s is refused", async (_name, data) => {
    const stub = scripted([json({ data })]);
    const failure = await failureOf(
      openAi().embed({ model: "m", texts: ["a", "b"], connection: connectionOf(stub.fetch) }),
    );
    expect(failure.message).toBe(
      "openai-compatible-embeddings: the embeddings API sent vectors whose indexes are not 0 to n - 1, each once",
    );
  });

  it("the tokens: prompt_tokens, else total_tokens, else the estimate; the model version only when it is a text", async () => {
    const answers = [
      json({
        data: [{ embedding: [1] }],
        usage: { prompt_tokens: 3, total_tokens: 9 },
        model: "v1",
      }),
      json({ data: [{ embedding: [1] }], usage: { total_tokens: 9 }, model: 5 }),
      json({ data: [{ embedding: [1] }], usage: "none" }),
    ];
    const read = [];
    for (const answer of answers)
      read.push(
        await openAi().embed({
          model: "m",
          texts: ["abcd"],
          connection: connectionOf(scripted([answer]).fetch),
        }),
      );
    expect(read.map((one) => [one.inputTokens, one.modelVersion])).toStrictEqual([
      [3, "v1"],
      [9, undefined],
      [2, undefined],
    ]);
    expect(Object.keys(present(read[1]))).toStrictEqual(["vectors", "inputTokens"]);
  });

  it("an answer that is no object has no vectors", async () => {
    const failure = await failureOf(
      openAi().embed({
        model: "m",
        texts: ["a"],
        connection: connectionOf(scripted([json([1])]).fetch),
      }),
    );
    expect(failure.message).toBe(
      "openai-compatible-embeddings: the embeddings API sent 0 vectors for 1 texts",
    );
  });

  it("a refused call is the API's error", async () => {
    const stub = scripted([json({ error: { message: "nope" } }, 400)]);
    const failure = await failureOf(
      openAi().embed({ model: "m", texts: ["a"], connection: connectionOf(stub.fetch) }),
    );
    expect(failure.message).toBe("embeddings API: HTTP 400: nope");
  });
});

describe("#1519: the AI Studio and Vertex AI wires", () => {
  const studio = new EmbeddingsHandler("ai-studio", {}, ["gemini-embedding-001"]);

  it("AI Studio: no task type and no dimensions unasked; the model id without `models/`", async () => {
    const stub = scripted([
      json({ embeddings: [{ values: [1] }], usageMetadata: { promptTokenCount: 0 } }),
    ]);
    const answer = await studio.embed({
      model: "models/gemini-embedding-001",
      texts: ["q"],
      connection: connectionOf(stub.fetch, { apiKey: "key", baseUrl: "https://g.test/v1beta" }),
    });
    expect(stub.seen[0]?.url).toBe(
      "https://g.test/v1beta/models/gemini-embedding-001:batchEmbedContents",
    );
    expect(stub.seen[0]?.body).toStrictEqual({
      requests: [{ model: "models/gemini-embedding-001", content: { parts: [{ text: "q" }] } }],
    });
    // a reported 0 is read as it is, never replaced by the estimate
    expect(answer.inputTokens).toBe(0);
  });

  it("AI Studio: an answer with no embeddings, or entries with no values, is refused", async () => {
    for (const [body, message] of [
      [{ other: 1 }, "gemini-embeddings: the embeddings API sent 0 vectors for 1 texts"],
      [
        { embeddings: [{ v: [1] }] },
        "gemini-embeddings: the embeddings API sent no vector for text 0",
      ],
      [[1], "gemini-embeddings: the embeddings API sent 0 vectors for 1 texts"],
    ] as const) {
      const failure = await failureOf(
        studio.embed({
          model: "gemini-embedding-001",
          texts: ["q"],
          connection: connectionOf(scripted([json(body)]).fetch, { apiKey: "key" }),
        }),
      );
      expect(failure.message).toBe(message);
    }
  });

  it("AI Studio: a usage with no whole count is estimated", async () => {
    const answer = await studio.embed({
      model: "gemini-embedding-001",
      texts: ["abcdef"],
      connection: connectionOf(
        scripted([
          json({ embeddings: [{ values: [1] }], usageMetadata: { promptTokenCount: "9" } }),
        ]).fetch,
        { apiKey: "key" },
      ),
    });
    expect(answer.inputTokens).toBe(2);
  });

  const vertexConnection = (fetch: ProviderConnection["fetch"]): ProviderConnection =>
    connectionOf(fetch, {
      apiKey: serviceAccountJson(),
      baseUrl: "https://v.test/v1/projects/p/locations/l/publishers/google",
      parameters: { tokenUrl: TOKEN_URL },
      clock: new InstantClock(seconds(10)),
    });

  it("Vertex AI: no task type unasked, autoTruncate off; one token exchange for two calls over one connection", async () => {
    const stub = scripted((url) =>
      url === TOKEN_URL
        ? token()
        : json({ predictions: [{ embeddings: { values: [1], statistics: { token_count: 0 } } }] }),
    );
    const vertex = new EmbeddingsHandler("vertex", {}, undefined, KEY_AUTH);
    const connection = vertexConnection(stub.fetch);
    const first = await vertex.embed({ model: "text-embedding-005", texts: ["a"], connection });
    await vertex.embed({ model: "text-embedding-005", texts: ["a"], connection });

    const predicts = stub.seen.filter((seen) => seen.url !== TOKEN_URL);
    expect(predicts[0]?.body).toStrictEqual({
      instances: [{ content: "a" }],
      parameters: { autoTruncate: false },
    });
    expect(stub.seen.filter((seen) => seen.url === TOKEN_URL)).toHaveLength(1);
    expect(predicts).toHaveLength(2);
    expect(first.inputTokens).toBe(0);
  });

  it("Vertex AI: a prediction that is no object, or one with no statistics, is refused or estimated", async () => {
    const vertex = new EmbeddingsHandler("vertex", {}, undefined, KEY_AUTH);
    const estimated = await vertex.embed({
      model: "text-embedding-005",
      texts: ["abcd"],
      connection: vertexConnection(
        scripted((url) =>
          url === TOKEN_URL
            ? token()
            : json({ predictions: [{ embeddings: { values: [1], statistics: "x" } }] }),
        ).fetch,
      ),
    });
    expect(estimated.inputTokens).toBe(2);
    for (const body of [{ predictions: [7] }, { other: 1 }]) {
      const failure = await failureOf(
        vertex.embed({
          model: "text-embedding-005",
          texts: ["a"],
          connection: vertexConnection(
            scripted((url) => (url === TOKEN_URL ? token() : json(body))).fetch,
          ),
        }),
      );
      expect(failure.message).toMatch(/^vertex-gemini-embeddings: the embeddings API sent /);
    }
  });

  it("Vertex AI's capabilities read the service-account key: a malformed one fails", async () => {
    const vertex = new EmbeddingsHandler("vertex", {}, undefined, KEY_AUTH);
    await expect(
      Promise.resolve().then(() =>
        vertex.capabilities("m", connectionOf(fetch, { apiKey: "not a key" })),
      ),
    ).rejects.toThrow();
    expect(await vertex.capabilities("m", vertexConnection(fetch))).toStrictEqual({
      model: "m",
      inputs: ["text"],
    });
    // the key is not read for another wire
    expect(
      await studio.capabilities("gemini-embedding-001", connectionOf(fetch, { apiKey: "x" })),
    ).toStrictEqual({ model: "gemini-embedding-001", inputs: ["text"] });
    expect(await studio.capabilities("other", connectionOf(fetch))).toBeUndefined();
  });
});
