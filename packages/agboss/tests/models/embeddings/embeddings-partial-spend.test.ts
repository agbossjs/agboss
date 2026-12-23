/**
 * Review 0.1.4 models-cloud I-4: an embedding call that failed after its provider answered — and billed — some of
 * its requests carries that spend with its error. The gateway prices it under the call's caller, model and
 * provider (`embeddingOf`); the run reports it to the step once (`runEmbeddings`); the error stays the original.
 */
import { describe, expect, it } from "vitest";
import { embeddingOf } from "../../../src/llm/embedding-call.js";
import { LiveEmbeddings, type EmbeddingService } from "../../../src/components/embeddings.js";
import { takenEmbeddingSpendOf, withEmbeddingSpend } from "../../../src/finops/embedding-spend.js";
import { CostSource } from "../../../src/finops/cost-source.js";
import { ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import type { ModelClients } from "../../../src/llm/gateway.js";
import { withPartialSpend } from "../../../src/models/transport/stream-partial.js";
import { usd } from "../../../src/units/index.js";
import { inStepFrame } from "./embeddings.fixture.js";

const PRICE = { inputPerMillion: usd(2), outputPerMillion: usd(0) };
const SPEC = { caller: "embeddings:docs", model: "m", modelProvider: "p", texts: ["a", "b"] };

/** Clients whose one embedding call fails with `error`, the model priced at `PRICE`. */
const failingClients = (error: Error): ModelClients =>
  ({
    embedClient: () => Promise.reject(error),
    pricing: (use: object) => ({ ...use, price: PRICE }),
  }) as never;

const billedRecord: UsageRecord = {
  caller: "embeddings:docs",
  model: "m",
  provider: "p",
  ...ZERO_USAGE,
  inputTokens: 40,
  costUsd: usd(0.00008),
  costSource: CostSource.PriceTable,
};

describe("review 0.1.4 I-4: the gateway prices what a failed call had billed", () => {
  it("a failure carrying a partial spend: priced as its tokens at the model's input price, attached to the same error", async () => {
    const failure = new Error("text 3 refused");
    withPartialSpend(failure, { usage: { ...ZERO_USAGE, inputTokens: 500_000, outputTokens: 7 } });

    const thrown = await embeddingOf(failingClients(failure), SPEC).catch(
      (error: unknown) => error,
    );

    expect(thrown).toBe(failure);
    expect(takenEmbeddingSpendOf(thrown)).toMatchObject({
      caller: "embeddings:docs",
      model: "m",
      provider: "p",
      inputTokens: 500_000,
      outputTokens: 0,
      costUsd: 1,
      costSource: CostSource.PriceTable,
    });
  });

  it("a failure with no partial spend is thrown as it is, carrying none", async () => {
    const failure = new Error("refused before anything was answered");

    const thrown = await embeddingOf(failingClients(failure), SPEC).catch(
      (error: unknown) => error,
    );

    expect(thrown).toBe(failure);
    expect(takenEmbeddingSpendOf(thrown)).toBeUndefined();
  });
});

describe("review 0.1.4 I-4: the carrier", () => {
  it("is taken once: a second read gives none, so the spend is reported once", () => {
    const error = new Error("x");
    withEmbeddingSpend(error, billedRecord);

    expect(takenEmbeddingSpendOf(error)).toBe(billedRecord);
    expect(takenEmbeddingSpendOf(error)).toBeUndefined();
  });

  it("a thrown value that is no object is wrapped, so the spend is never dropped; none is read off a primitive", () => {
    const carrier = withEmbeddingSpend("boom", billedRecord);

    expect(carrier).toBeInstanceOf(Error);
    expect((carrier as Error).message).toBe("boom");
    expect((carrier as Error).cause).toBe("boom");
    expect(takenEmbeddingSpendOf(carrier)).toBe(billedRecord);
    expect(takenEmbeddingSpendOf("boom")).toBeUndefined();
    expect(takenEmbeddingSpendOf(null)).toBeUndefined();
  });
});

describe("review 0.1.4 I-4: the run reports it to the step, once, and fails as the call did", () => {
  const serviceFailingWith = (error: Error): EmbeddingService => ({
    target: (model) => ({ model, modelProvider: "p" }),
    batchSize: () => undefined,
    priceOf: () => PRICE,
    call: () => Promise.reject(error),
  });

  it("the billed record is reported to the step's report, and the error is the call's own", async () => {
    const failure = withEmbeddingSpend(new Error("text 3 refused"), billedRecord) as Error;
    const reported: UsageRecord[] = [];

    const thrown = await inStepFrame(
      () => new LiveEmbeddings("docs", serviceFailingWith(failure)).embed("m", ["a", "b"]),
      { report: (record) => reported.push(record) },
    ).catch((error: unknown) => error);

    expect(thrown).toBe(failure);
    expect(reported).toEqual([billedRecord]);
  });

  it("a failure with nothing billed reports nothing", async () => {
    const reported: UsageRecord[] = [];

    await inStepFrame(
      () => new LiveEmbeddings("docs", serviceFailingWith(new Error("x"))).embed("m", ["a"]),
      { report: (record) => reported.push(record) },
    ).catch(() => undefined);

    expect(reported).toEqual([]);
  });
});
