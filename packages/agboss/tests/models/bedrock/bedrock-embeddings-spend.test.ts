/**
 * Review 0.1.4 models-cloud I-4: Titan and Nova embed one text a request, so one `embed` of many texts is many
 * billed requests. When a later one fails, the requests already answered were billed: their spend travels with the
 * error to the step's report (the ledger and the budgets) and the instance's meters — never dropped, and so never
 * billed again unseen by a retry.
 */
import { describe, expect, it } from "vitest";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { LiveEmbeddings, embeddingServiceOf } from "../../../src/components/embeddings.js";
import { secret } from "../../../src/environments/secret.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { BedrockEmbeddingsDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { ModelCost } from "../../../src/models/cost.js";
import { ModelProvider } from "../../../src/models/index.js";
import { seconds, usd } from "../../../src/units/index.js";
import { createProviderGateway } from "../../../src/llm/gateway.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelPricingOf } from "../../../src/models/workflow-models.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { CostSource } from "../../../src/finops/cost-source.js";
import { inStepFrame } from "../embeddings/embeddings.fixture.js";
import { instanceCalls } from "../gateway.js";
import { json } from "../gemini/gemini.fixture.js";

const TITAN = "amazon.titan-embed-text-v2:0";
const NOVA = "amazon.nova-2-multimodal-embeddings-v1:0";
const COHERE = "cohere.embed-v4:0";

@ModelProvider({
  name: "bedrock-spend-provider",
  description: "Bedrock embeddings on keys",
  driver: BedrockEmbeddingsDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({
      accessKeyId: secret("BEDROCK_KEY"),
      secretAccessKey: secret("BEDROCK_SECRET"),
    }),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices({
    [TITAN]: { inputPerMillion: usd(0.02), outputPerMillion: usd(0) },
    [NOVA]: { inputPerMillion: usd(0.135), outputPerMillion: usd(0) },
    [COHERE]: { inputPerMillion: usd(0.12), outputPerMillion: usd(0) },
  }),
})
class SpendProvider {}

const ENV = {
  BEDROCK_KEY: "AKIDEXAMPLE",
  BEDROCK_SECRET: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

/** A runtime that answers the requests in order, one answer each. */
function scripted(answers: readonly (() => Response)[]): {
  fetch: ProviderFetch;
  sent: () => number;
} {
  let at = 0;
  const fetch: ProviderFetch = () => {
    const answer = answers[at] ?? (() => json({ message: "no more answers" }, 500));
    at += 1;
    return Promise.resolve(answer());
  };
  return { fetch, sent: () => at };
}

const titanAnswer = (tokens?: number) => () =>
  json({ embedding: [0.5, 0.5], ...(tokens === undefined ? {} : { inputTextTokenCount: tokens }) });
const novaAnswer = (tokens: number) => () =>
  new Response(JSON.stringify({ embeddings: [{ embedding: [0.5, 0.5] }] }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-amzn-bedrock-input-token-count": String(tokens),
    },
  });
const tooLong = () => json({ message: "Too many input tokens. Max input tokens: 8192" }, 400);

/** `embed` of `texts` in a step's frame over the scripted runtime: the error it fails with and what was reported. */
async function failedEmbed(model: string, texts: readonly string[], fetch: ProviderFetch) {
  const directory = ModelProviderDirectory.of([SpendProvider]);
  const usage: UsageRecord[] = [];
  const gateway = createProviderGateway(directory, {
    env: ENV,
    calls: instanceCalls(),
    send: fetch,
  });
  const service = embeddingServiceOf([SpendProvider], gateway, modelPricingOf(directory));
  if (service === undefined) throw new Error("the gateway embeds");
  const error = await inStepFrame(
    () => new LiveEmbeddings("docs-rag", service).embed(model, [...texts]),
    { report: (record) => usage.push(record) },
  ).catch((failure: unknown) => failure);
  return { error, usage };
}

describe("review 0.1.4 I-4: the spend of the requests answered before one failed", () => {
  it("Titan: two texts answered, the third refused as too long — their tokens are reported once, priced, and the call still fails as it did", async () => {
    const server = scripted([titanAnswer(3), titanAnswer(4), tooLong]);

    const { error, usage } = await failedEmbed(TITAN, ["a", "b", "c"], server.fetch);

    expect(error).toBeInstanceOf(ModelCallError);
    expect(error).toMatchObject({ provider: "bedrock-spend-provider", model: TITAN });
    expect((error as Error).message).toContain("bedrock-embeddings: a text is longer");
    expect(server.sent()).toBe(3);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      caller: "embeddings:docs-rag",
      model: TITAN,
      inputTokens: 7,
      outputTokens: 0,
      provider: "bedrock-spend-provider",
      costSource: CostSource.PriceTable,
    });
    expect(usage[0]?.costUsd).toBeCloseTo((7 * 0.02) / 1_000_000, 15);
  });

  it("Titan: a request answered with no count of its own is estimated beside what the others reported, never the one that failed", async () => {
    const server = scripted([
      titanAnswer(3),
      titanAnswer(),
      () => json({ message: "Malformed input request" }, 400),
    ]);

    const { error, usage } = await failedEmbed(
      TITAN,
      ["abcd", "abcdefgh", "x".repeat(400)],
      server.fetch,
    );

    expect(error).toBeInstanceOf(BedrockError);
    // 3 reported, 8 bytes estimated at a token per 3 (3) — the refused text not counted
    expect(usage.map((record) => record.inputTokens)).toEqual([6]);
  });

  it("Nova: the token header of the answered request is what is charged", async () => {
    const server = scripted([novaAnswer(11), tooLong]);

    const { usage } = await failedEmbed(NOVA, ["a", "b"], server.fetch);

    expect(usage.map((record) => record.inputTokens)).toEqual([11]);
    expect(usage[0]?.costUsd).toBeCloseTo((11 * 0.135) / 1_000_000, 15);
  });

  it("Nova: ignores Titan's inputTextTokenCount body field when no token header is sent", async () => {
    const server = scripted([
      () => json({ embeddings: [{ embedding: [0.5, 0.5] }], inputTextTokenCount: 99 }),
      tooLong,
    ]);

    const { usage } = await failedEmbed(NOVA, ["abcdefgh", "b"], server.fetch);

    expect(usage.map((record) => record.inputTokens)).toEqual([3]);
  });

  it("an answered request whose vectors do not fit is billed all the same: its spend is reported with the failure", async () => {
    const server = scripted([
      titanAnswer(5),
      () => json({ embedding: [1], inputTextTokenCount: 6 }),
    ]);

    const { error, usage } = await failedEmbed(TITAN, ["a", "b"], server.fetch);

    expect(error).toBeInstanceOf(Error);
    expect(usage.map((record) => record.inputTokens)).toEqual([11]);
  });

  it("the first request refused: nothing was billed, nothing is reported", async () => {
    const server = scripted([tooLong]);

    const { error, usage } = await failedEmbed(TITAN, ["a", "b"], server.fetch);

    expect(error).toBeInstanceOf(ModelCallError);
    expect(usage).toEqual([]);
  });

  it("Cohere: one request of the batch, refused: nothing billed, nothing reported", async () => {
    const server = scripted([tooLong]);

    const { usage } = await failedEmbed(COHERE, ["a", "b"], server.fetch);

    expect(usage).toEqual([]);
  });
});
