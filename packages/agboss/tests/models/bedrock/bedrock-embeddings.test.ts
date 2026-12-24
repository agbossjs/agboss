/**
 * #1618 AC3: `BedrockEmbeddingsDriver` — Titan Text Embeddings v2 (one text a request, the batch fanned out
 * through the provider's gate), Cohere Embed v3 and v4 (a batch a request, `truncate: "NONE"`) and Amazon Nova's:
 * signed `InvokeModel`, exact tokens billed under `@Budget` and `RateLimitPolicy`, a vector of the wrong
 * length or a text too long failing closed.
 */
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { LiveEmbeddings } from "../../../src/components/embeddings.js";
import { secret } from "../../../src/environments/secret.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { BedrockEmbeddingsDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { ModelCost } from "../../../src/models/cost.js";
import { ModelProvider, RateLimitPolicy } from "../../../src/models/index.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { seconds, usd } from "../../../src/units/index.js";
import { embeddingServiceOf } from "../../../src/components/embeddings.js";
import { createProviderGateway } from "../../../src/llm/gateway.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelPricingOf } from "../../../src/models/workflow-models.js";
import type { ModelProviderType } from "../../../src/models/model-provider.decorator.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import { until } from "../../helpers/until.js";
import { inStepFrame } from "../embeddings/embeddings.fixture.js";
import { instanceCalls } from "../gateway.js";
import { json } from "../gemini/gemini.fixture.js";

const ENV = {
  BEDROCK_KEY: "AKIDEXAMPLE",
  BEDROCK_SECRET: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

/** The application's `EmbeddingService` over `providers` and a scripted fetch, the process's variables being `env`. */
function serviceOver(
  providers: readonly ModelProviderType[],
  send: ProviderFetch,
  env: NodeJS.ProcessEnv = ENV,
) {
  const directory = ModelProviderDirectory.of(providers);
  const gateway = createProviderGateway(directory, { env, calls: instanceCalls(), send });
  const service = embeddingServiceOf(providers, gateway, modelPricingOf(directory));
  if (service === undefined) throw new Error("the gateway embeds");
  return service;
}

const PRICES = {
  "amazon.titan-embed-text-v2:0": { inputPerMillion: usd(0.02), outputPerMillion: usd(0) },
  "cohere.embed-english-v3": { inputPerMillion: usd(0.1), outputPerMillion: usd(0) },
  "cohere.embed-v4:0": { inputPerMillion: usd(0.12), outputPerMillion: usd(0) },
  "amazon.nova-2-multimodal-embeddings-v1:0": {
    inputPerMillion: usd(0.135),
    outputPerMillion: usd(0),
  },
};

@ModelProvider({
  name: "bedrock-embeddings-provider",
  description: "Bedrock embeddings on keys",
  driver: BedrockEmbeddingsDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({
      accessKeyId: secret("BEDROCK_KEY"),
      secretAccessKey: secret("BEDROCK_SECRET"),
    }),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(PRICES),
})
class BedrockEmbeddingsProvider {}

@ModelProvider({
  name: "bedrock-unnormalized-provider",
  description: "Titan without normalizing, on the role",
  driver: BedrockEmbeddingsDriver({ region: "us-east-1", normalize: false }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(PRICES),
})
class UnnormalizedProvider {}

@ModelProvider({
  name: "bedrock-gated-provider",
  description: "Titan, one call at a time",
  driver: BedrockEmbeddingsDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({
      accessKeyId: secret("BEDROCK_KEY"),
      secretAccessKey: secret("BEDROCK_SECRET"),
    }),
  }),
  timeout: seconds(30),
  rateLimitPolicy: RateLimitPolicy.of({ maxConcurrentCalls: 1 }),
  cost: ModelCost.fromPrices(PRICES),
})
class GatedProvider {}

@ModelProvider({
  name: "bedrock-one-by-one-provider",
  description: "Titan, a text a call: each request checked against the budget before it goes",
  driver: BedrockEmbeddingsDriver({
    region: "us-east-1",
    maxBatchSize: 1,
    auth: AwsAuth.credentials({
      accessKeyId: secret("BEDROCK_KEY"),
      secretAccessKey: secret("BEDROCK_SECRET"),
    }),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(PRICES),
})
class OneByOneProvider {}

/** The request the fake runtime got. */
interface Seen {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

/** A runtime that answers `answer` for each request and records it. */
function runtime(answer: (body: Record<string, unknown>, seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetch = (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const entry: Seen = {
      url: url instanceof Request ? url.url : url.toString(),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >,
    };
    seen.push(entry);
    return Promise.resolve(answer(entry.body, entry));
  };
  return { fetch, seen };
}

const titan =
  (tokens = 3) =>
  (body: Record<string, unknown>) => {
    const dimensions = typeof body.dimensions === "number" ? body.dimensions : 4;
    return json({
      embedding: Array.from({ length: dimensions }, () => 0.5),
      inputTextTokenCount: tokens,
    });
  };

const embed = (
  providers: Parameters<typeof serviceOver>[0],
  fetch: Parameters<typeof serviceOver>[1],
  env?: NodeJS.ProcessEnv,
) => new LiveEmbeddings("docs-rag", serviceOver(providers, fetch, env));

describe("#1618 AC3: Titan Text Embeddings v2", () => {
  it("is one signed InvokeModel a text, in order, with dimensions and normalize, and sums the tokens the model counted", async () => {
    const server = runtime(titan(3));

    const run = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embed(
        "amazon.titan-embed-text-v2:0",
        ["a", "b", "c"],
        {
          dimensions: 256,
        },
      ),
    );

    expect(server.seen.map((request) => request.body.inputText)).toEqual(["a", "b", "c"]);
    expect(server.seen[0]?.body).toEqual({ inputText: "a", normalize: true, dimensions: 256 });
    expect(server.seen[0]?.url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-embed-text-v2%3A0/invoke",
    );
    expect(server.seen[0]?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=.*host.*, Signature=[0-9a-f]{64}$/,
    );
    expect(run.value.vectors).toHaveLength(3);
    expect(run.value.vectors[0]).toHaveLength(256);
    // one call of the batch (#1732: no batch of the model's), its requests' tokens summed, exact
    expect(run.usage.map((record) => record.inputTokens)).toEqual([9]);
    expect(run.value.tokens).toBe(9);
    expect(run.value.costUsd).toBeCloseTo((9 * 0.02) / 1_000_000, 15);
  });

  it("normalize is on by default and off when the driver says so", async () => {
    const server = runtime(titan());

    await inStepFrame(() =>
      embed([UnnormalizedProvider], server.fetch, {
        AWS_ACCESS_KEY_ID: "k",
        AWS_SECRET_ACCESS_KEY: "s",
      }).embed("amazon.titan-embed-text-v2:0", ["a"]),
    );

    expect(server.seen[0]?.body).toEqual({ inputText: "a", normalize: false });
  });

  it("under AwsAuth.iam() it needs no static key in the application's environment: the role's keys come from the process's AWS_ACCESS_KEY_ID", async () => {
    const server = runtime(titan());

    await inStepFrame(() =>
      embed([UnnormalizedProvider], server.fetch, {
        AWS_ACCESS_KEY_ID: "ROLEKEY",
        AWS_SECRET_ACCESS_KEY: "ROLESECRET",
        AWS_SESSION_TOKEN: "ROLETOKEN",
      }).embed("amazon.titan-embed-text-v2:0", ["a"]),
    );

    expect(server.seen[0]?.headers.authorization).toContain("Credential=ROLEKEY/");
    expect(server.seen[0]?.headers["x-amz-security-token"]).toBe("ROLETOKEN");
  });

  it("sends every request through the provider's gate: with one room, the second text of two calls waits for the first", async () => {
    const released: (() => void)[] = [];
    let inFlight = 0;
    let most = 0;
    const fetch: ProviderFetch = () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      return new Promise<Response>((resolve) => {
        released.push(() => {
          inFlight -= 1;
          resolve(titan()({}));
        });
      });
    };
    const service = serviceOver([GatedProvider], fetch);
    const call = (text: string) =>
      inStepFrame(() =>
        new LiveEmbeddings("docs-rag", service).embed("amazon.titan-embed-text-v2:0", [text]),
      );

    const both = Promise.all([call("a"), call("b")]);
    await until(() => released.length === 1, "the first request");
    // the other call is in the gate's queue: give the loop turns to send it, if it would
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(released).toHaveLength(1);
    released.shift()?.();
    await until(() => released.length === 1, "the second request");
    released.shift()?.();
    await both;

    expect(most).toBe(1);
  });

  it("fails closed when the vector is not the length asked (a dimension mismatch)", async () => {
    const server = runtime(() => json({ embedding: [0.1, 0.2, 0.3], inputTextTokenCount: 1 }));

    await expect(
      inStepFrame(() =>
        embed([BedrockEmbeddingsProvider], server.fetch).embed(
          "amazon.titan-embed-text-v2:0",
          ["a"],
          { dimensions: 1024 },
        ),
      ),
    ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
  });

  it("fails closed when Titan refuses a text that is too long: nothing is cut", async () => {
    const server = runtime(() =>
      json({ message: "Too many input tokens. Max input tokens: 8192" }, 400),
    );

    const failure = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embed("amazon.titan-embed-text-v2:0", [
        "x".repeat(100),
      ]),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ModelCallError);
    expect(failure).toMatchObject({ code: "model.unsupported-input", kind: "text" });
    expect((failure as Error).message).toContain("none is cut");
    expect(((failure as Error).cause as BedrockError).status).toBe(400);
    expect(server.seen).toHaveLength(1);
  });

  it("another 400 stays the service's own error, with its status", async () => {
    const server = runtime(() => json({ message: "Malformed input request" }, 400));

    const failure = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embed("amazon.titan-embed-text-v2:0", ["x"]),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BedrockError);
    expect(failure).toMatchObject({ status: 400 });
  });

  it("falls back to an estimate when the model reports no count", async () => {
    const server = runtime(() => json({ embedding: [1, 2] }));

    const run = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embed("amazon.titan-embed-text-v2:0", [
        "abcdef",
      ]),
    );

    expect(run.value.tokens).toBe(2);
  });
});

describe("#1618 AC3: Cohere Embed v3 and v4", () => {
  const cohere = (floats: boolean) => (body: Record<string, unknown>) => {
    const texts = body.texts as string[];
    const vectors = texts.map(() => [0.1, 0.2, 0.3, 0.4]);
    return json(
      floats
        ? { embeddings: { float: vectors }, response_type: "embeddings_by_type", id: "x" }
        : { embeddings: vectors, response_type: "embeddings_floats", id: "x" },
      200,
    );
  };

  it("sends a batch's texts in one request (no Cohere ceiling of its own: the provider says), never truncating, document texts as search_document", async () => {
    const server = runtime(cohere(true));
    const texts = Array.from({ length: 200 }, (_, at) => `t${String(at)}`);

    const run = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embedDocuments(
        "cohere.embed-english-v3",
        texts,
      ),
    );

    // no batch of the driver's or the model's (#1732): the texts in one request, the provider says
    expect(server.seen.map((request) => (request.body.texts as string[]).length)).toEqual([200]);
    expect(server.seen[0]?.body).toMatchObject({
      input_type: "search_document",
      embedding_types: ["float"],
      truncate: "NONE",
    });
    expect(run.value.vectors).toHaveLength(200);
  });

  it("a query is search_query; v3's plain list of vectors is read as well", async () => {
    const server = runtime(cohere(false));

    const run = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embedQuery(
        "cohere.embed-english-v3",
        "what?",
      ),
    );

    expect(server.seen[0]?.body.input_type).toBe("search_query");
    expect(run.value.vector).toHaveLength(4);
  });

  it("reads the tokens from x-amzn-bedrock-input-token-count, and estimates when the header is not there", async () => {
    const counted = runtime((body) => {
      const response = cohere(true)(body);
      response.headers.set("x-amzn-bedrock-input-token-count", "42");
      return response;
    });
    const uncounted = runtime(cohere(true));

    const withHeader = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], counted.fetch).embed("cohere.embed-english-v3", [
        "a",
        "b",
      ]),
    );
    const without = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], uncounted.fetch).embed("cohere.embed-english-v3", [
        "abcdef",
        "ab",
      ]),
    );

    expect(withHeader.value.tokens).toBe(42);
    expect(without.value.tokens).toBe(3);
  });

  it("v4 takes output_dimension; a vector of another length fails closed", async () => {
    const ok = runtime(cohere(true));
    const wrong = runtime(cohere(true));

    await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], ok.fetch).embed("cohere.embed-v4:0", ["a"], {
        dimensions: 4,
      }),
    );
    await expect(
      inStepFrame(() =>
        embed([BedrockEmbeddingsProvider], wrong.fetch).embed("cohere.embed-v4:0", ["a"], {
          dimensions: 1536,
        }),
      ),
    ).rejects.toBeInstanceOf(ConfigError.ModelProvider);

    expect(ok.seen[0]?.body.output_dimension).toBe(4);
  });

  it("an answer with no embeddings is refused", async () => {
    const server = runtime(() => json({ id: "x" }));

    await expect(
      inStepFrame(() =>
        embed([BedrockEmbeddingsProvider], server.fetch).embed("cohere.embed-english-v3", ["a"]),
      ),
    ).rejects.toBeInstanceOf(ConfigError.ModelProvider);
  });
});

describe("#1618 AC3: Amazon Nova embeddings", () => {
  it("is one single-embedding request a text, a query for retrieval and a document for the index, truncation never silent", async () => {
    const server = runtime(() => {
      const response = json({ embeddings: [{ embeddingType: "TEXT", embedding: [0.1, 0.2] }] });
      response.headers.set("x-amzn-bedrock-input-token-count", "7");
      return response;
    });

    const run = await inStepFrame(() =>
      embed([BedrockEmbeddingsProvider], server.fetch).embedQuery(
        "amazon.nova-2-multimodal-embeddings-v1:0",
        "q",
        {
          dimensions: 2,
        },
      ),
    );

    expect(server.seen[0]?.body).toEqual({
      schemaVersion: "nova-multimodal-embed-v1",
      taskType: "SINGLE_EMBEDDING",
      singleEmbeddingParams: {
        embeddingPurpose: "TEXT_RETRIEVAL",
        embeddingDimension: 2,
        text: { truncationMode: "NONE", value: "q" },
      },
    });
    expect(run.value.tokens).toBe(7);
    expect(run.value.costUsd).toBeCloseTo((7 * 0.135) / 1_000_000, 15);
  });
});

describe("#1618 AC3: batch sizes and budgets", () => {
  it("is the driver's own maxBatchSize when it names one, and none of the model's (#1732)", () => {
    expect(
      BedrockEmbeddingsDriver({ region: "us-east-1", maxBatchSize: 10 }).requestFields.maxBatchSize,
    ).toBe(10);
    expect(BedrockEmbeddingsDriver({ region: "us-east-1" }).requestFields).not.toHaveProperty(
      "maxBatchSize",
    );
  });

  it("with maxBatchSize: 1 each Titan request's worst case is checked against the budget before it is sent", async () => {
    const server = runtime(titan(1));
    let asked = 0;

    const failure = await inStepFrame(
      () =>
        embed([OneByOneProvider], server.fetch).embed("amazon.titan-embed-text-v2:0", [
          "aa",
          "bb",
          "cc",
        ]),
      {
        breachIf: () => {
          asked += 1;
          return asked === 2 ? (new Error("budget") as never) : undefined;
        },
      },
    ).catch((error: unknown) => error);

    expect((failure as Error).message).toBe("budget");
    // the first text was sent and charged; the second never left
    expect(server.seen).toHaveLength(1);
  });

  it("serves only the embedding families it knows: another model is unserved", async () => {
    const server = runtime(titan());

    await expect(
      inStepFrame(() =>
        embed([BedrockEmbeddingsProvider], server.fetch).embed("anthropic.claude-3-haiku", ["a"]),
      ),
    ).rejects.toThrow();
    expect(server.seen).toHaveLength(0);
  });
});
