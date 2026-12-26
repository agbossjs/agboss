/**
 * Review 0.1.4 B1, B2: a provider that answered 2xx billed the request, whatever becomes of its answer, and what it
 * billed is recorded once, under the caller that made the call — for every embeddings driver, and when one signal
 * stops the calls of several callers with one reason object.
 */
import { describe, expect, it } from "vitest";
import { secret } from "../../../src/environments/secret.js";
import { AwsAuth, AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { BedrockEmbeddingsDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { AzureOpenAIEmbeddingsDriver } from "../../../src/models/azure/azure-drivers.js";
import { ModelCost } from "../../../src/models/cost.js";
import { ModelProvider } from "../../../src/models/index.js";
import type { ModelProviderType } from "../../../src/models/model-provider.decorator.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelPricingOf } from "../../../src/models/workflow-models.js";
import { createProviderGateway } from "../../../src/llm/gateway.js";
import { LiveEmbeddings, embeddingServiceOf } from "../../../src/components/embeddings.js";
import {
  BilledRequests,
  billedEmbedding,
  inputOf,
} from "../../../src/models/embeddings/billed-requests.js";
import { partialSpendOf, withPartialSpend } from "../../../src/models/transport/stream-partial.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { seconds, usd } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import {
  ENV as BASE_ENV,
  GeminiEmbeddingsProvider,
  OpenAiEmbeddingsProvider,
  TOKEN_URL,
  VertexEmbeddingsProvider,
  inStepFrame,
  json,
} from "./embeddings.fixture.js";

const TITAN = "amazon.titan-embed-text-v2:0";
const costOf = (model: string) =>
  ModelCost.fromPrices({ [model]: { inputPerMillion: usd(0.02), outputPerMillion: usd(0) } });

@ModelProvider({
  name: "billed-titan-provider",
  description: "Titan: one text a request",
  driver: BedrockEmbeddingsDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({
      accessKeyId: secret("BILLED_KEY"),
      secretAccessKey: secret("BILLED_SECRET"),
    }),
  }),
  timeout: seconds(30),
  cost: costOf(TITAN),
})
class TitanProvider {}

@ModelProvider({
  name: "billed-azure-provider",
  description: "Azure's embeddings",
  driver: AzureOpenAIEmbeddingsDriver({
    endpoint: "https://res.openai.azure.com",
    auth: AzureAuth.apiKey(secret("BILLED_SECRET")),
  }),
  timeout: seconds(30),
  cost: costOf("text-embedding-3-small"),
})
class AzureProvider {}

const ENV = { ...BASE_ENV, BILLED_KEY: "AKIDEXAMPLE", BILLED_SECRET: "example-secret" };

function serviceOf(provider: ModelProviderType, send: ProviderFetch) {
  const directory = ModelProviderDirectory.of([provider]);
  const gateway = createProviderGateway(directory, { env: ENV, calls: instanceCalls(), send });
  const service = embeddingServiceOf([provider], gateway, modelPricingOf(directory));
  if (service === undefined) throw new Error("the provider embeds");
  return service;
}

/** What one `embed` of two texts reports when its provider answers `reply` with a 200. */
async function reportedOf(provider: ModelProviderType, model: string, reply: () => Response) {
  const usage: UsageRecord[] = [];
  const sent: string[] = [];
  const send: ProviderFetch = (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.startsWith(TOKEN_URL))
      return Promise.resolve(json({ access_token: "t", expires_in: 3600 }));
    sent.push(url);
    return Promise.resolve(reply());
  };
  const failure = await inStepFrame(
    () => new LiveEmbeddings("docs", serviceOf(provider, send)).embed(model, ["a", "b"]),
    { report: (record) => usage.push(record) },
  ).catch((error: unknown) => error);
  return { failure, sent: sent.length, tokens: usage.map((record) => record.inputTokens) };
}

const OPENAI = {
  data: [{ index: 0, embedding: [1, 2] }],
  model: "m",
  usage: { prompt_tokens: 700, total_tokens: 700 },
};

describe("review 0.1.4 B1: a 200 whose answer cannot be used was billed", () => {
  // `tokens`: what the one vector for two texts reported (Vertex counts per text: the missing one is estimated)
  const cases: [string, ModelProviderType, string, object, number][] = [
    ["openai-compatible", OpenAiEmbeddingsProvider, "text-embedding-3-small", OPENAI, 700],
    ["azure", AzureProvider, "text-embedding-3-small", OPENAI, 700],
    [
      "ai-studio",
      GeminiEmbeddingsProvider,
      "gemini-embedding-001",
      { embeddings: [{ values: [1, 2] }], usageMetadata: { promptTokenCount: 700 } },
      700,
    ],
    [
      "vertex",
      VertexEmbeddingsProvider,
      "text-embedding-005",
      { predictions: [{ embeddings: { values: [1, 2], statistics: { token_count: 700 } } }] },
      701,
    ],
    ["titan", TitanProvider, TITAN, { embedding: ["x"], inputTextTokenCount: 700 }, 700],
  ];

  it.each(cases)(
    "%s: an answer of the wrong shape fails the call, its reported tokens recorded once",
    async (_name, provider, model, body, tokens) => {
      const told = await reportedOf(provider, model, () => json(body));

      expect(String(told.failure)).toContain("embeddings API sent");
      expect([told.sent, told.tokens]).toEqual([1, [tokens]]);
    },
  );

  it.each(cases)(
    "%s: a 200 that is no JSON fails the call, its tokens estimated and recorded once",
    async (name, provider, model) => {
      const told = await reportedOf(provider, model, () => new Response("<html>"));

      expect(String(told.failure)).toContain("an answer that is no JSON");
      // one token a text; Titan was sent the first text only
      expect([told.sent, told.tokens]).toEqual([1, [name === "titan" ? 1 : 2]]);
    },
  );

  it.each(cases)("%s: a refused request billed nothing", async (_name, provider, model) => {
    const told = await reportedOf(provider, model, () => json({ error: { message: "no" } }, 400));

    expect(told.failure).toBeInstanceOf(Error);
    expect(told.tokens).toEqual([]);
  });
});

describe("review 0.1.4 B2: calls stopped by one signal share its reason, never their spend", () => {
  /** Titan that answers the first `answered` requests of a caller (its texts' first letter), then hangs until the abort. */
  function titan(answered: Readonly<Record<string, number>>, allHung: () => void): ProviderFetch {
    const seen = new Map<string, number>();
    let hung = 0;
    return (_input, init) => {
      const text = (JSON.parse(init?.body as string) as { inputText: string }).inputText;
      const who = text.charAt(0);
      const count = (seen.get(who) ?? 0) + 1;
      seen.set(who, count);
      if (count <= (answered[who] ?? 0))
        return Promise.resolve(
          json({ embedding: [1, 2], inputTextTokenCount: who === "a" ? 100 : 7 }),
        );
      const stopped = new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
      hung += 1;
      if (hung === 2) allHung();
      return stopped;
    };
  }

  async function run(answered: Readonly<Record<string, number>>) {
    const stop = new AbortController();
    const reason = new Error("the app is stopping");
    const usage: UsageRecord[] = [];
    const service = serviceOf(
      TitanProvider,
      titan(answered, () => {
        stop.abort(reason);
      }),
    );
    const embed = (who: string) =>
      new LiveEmbeddings(who, service)
        .embed(TITAN, [`${who}1`, `${who}2`, `${who}3`], { signal: stop.signal })
        .catch((error: unknown) => error);
    const { value: failures } = await inStepFrame(() => Promise.all([embed("a"), embed("b")]), {
      report: (record) => usage.push(record),
    });
    const billed = usage.map(({ caller, inputTokens }) => [caller, inputTokens]).sort();
    return {
      billed,
      failures,
      reason,
      late: () => inStepFrame(() => embed("b"), { report: (record) => usage.push(record) }),
      usage,
    };
  }

  it("both had billed requests: each spend is recorded under its own caller, and both see the reason itself", async () => {
    const { billed, failures, reason } = await run({ a: 1, b: 1 });

    expect(billed).toEqual([
      ["embeddings:a", 100],
      ["embeddings:b", 7],
    ]);
    expect(failures[0]).toBe(reason);
    expect(failures[1]).toBe(reason);
  });

  it("one had billed nothing — then, or begun after the stop: it records nothing", async () => {
    const { billed, late, usage } = await run({ a: 1, b: 0 });

    expect(billed).toEqual([["embeddings:a", 100]]);
    await late();
    expect(usage).toHaveLength(1);
  });
});

describe("the requests one embedding call was billed for", () => {
  it("each counts what it reported, and only one that reported nothing is estimated", () => {
    const billed = new BilledRequests();
    expect(billed.isEmpty).toBe(true);
    billed.counted(5);
    expect(billed.inputTokens()).toBe(0);

    billed.answered(new Response(), ["abcdef"], 40);
    billed.counted(undefined);
    billed.answered(new Response(), ["abcdef", "a"]);
    expect(billed.isEmpty).toBe(false);
    expect([billed.inputTokens(), billed.isEstimated]).toEqual([43, true]);
    expect(inputOf(billed)).toStrictEqual({ inputTokens: 43, isEstimated: true });

    billed.counted(9);
    expect([billed.inputTokens(), billed.isEstimated]).toEqual([49, false]);
    expect(inputOf(billed)).toStrictEqual({ inputTokens: 49 });
  });

  it("merges the failing request's partial spend and estimate flag with prior answered requests", async () => {
    const failWith = async (
      setup: (billed: BilledRequests) => void,
      own?: { readonly inputTokens: number; readonly isEstimated?: boolean },
    ) => {
      const base = new Error("boom");
      const err =
        own === undefined
          ? base
          : withPartialSpend(base, {
              usage: {
                inputTokens: own.inputTokens,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
              ...(own.isEstimated === true ? { isEstimated: true as const } : {}),
            });
      const thrown = await billedEmbedding((billed) => {
        setup(billed);
        return Promise.reject(err);
      }).catch((error: unknown) => error);
      return partialSpendOf(thrown);
    };

    expect(
      await failWith((b) => {
        b.answered(new Response(), ["a"], 50);
      }),
    ).toStrictEqual({
      usage: { inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    expect(
      await failWith(
        (b) => {
          b.answered(new Response(), ["a"], 50);
        },
        {
          inputTokens: 12,
          isEstimated: false,
        },
      ),
    ).toStrictEqual({
      usage: { inputTokens: 62, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    expect(
      await failWith(
        (b) => {
          b.answered(new Response(), ["a"], 50);
        },
        {
          inputTokens: 12,
          isEstimated: true,
        },
      ),
    ).toStrictEqual({
      usage: { inputTokens: 62, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      isEstimated: true,
    });
    expect(
      await failWith(
        (b) => {
          b.answered(new Response(), ["abcdef"]);
        },
        {
          inputTokens: 12,
          isEstimated: false,
        },
      ),
    ).toStrictEqual({
      usage: { inputTokens: 14, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      isEstimated: true,
    });
  });

  it("a page of a proxy is no answer of the provider's, unless a header counts its tokens", () => {
    const page = () => new Response("<html/>", { headers: { "content-type": "text/html" } });
    const billed = new BilledRequests();

    billed.answered(page(), ["abcdef"]);
    expect(billed.isEmpty).toBe(true);
    billed.answered(page(), ["abcdef"], 5);
    expect(billed.inputTokens()).toBe(5);

    // an answer that only its label calls a page is one of its own, never the count of the one before
    billed.answered(page(), ["abcdef"]);
    billed.counted(7);
    expect([billed.inputTokens(), billed.isEstimated]).toEqual([12, false]);
    billed.answered(page(), ["abcdef"]);
    billed.counted(undefined);
    expect([billed.inputTokens(), billed.isEstimated]).toEqual([14, true]);
  });
});
