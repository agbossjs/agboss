/**
 * #1519 AC2: embeddings are metered and capped like chat — texts split into requests of the driver's batch
 * size, each request's spend charged when it is answered (exact tokens and USD, in the ledger), each request's
 * worst case checked against the budgets before it is sent, so a budget stops the call before it is breached;
 * a model with no price is never sent. Fake HTTP: $0, no network.
 */
import { describe, expect, it } from "vitest";
import { BudgetScope } from "../../../src/budgets/budget.js";
import {
  BudgetMeter,
  counterOf,
  type ExecutionBudgetRecord,
} from "../../../src/budgets/execution-budgets.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { LiveEmbeddings } from "../../../src/components/embeddings.js";
import { withEmbeddingSpend } from "../../../src/components/rag-retrieval.js";
import { SpendOutsideStepError } from "../../../src/components/spend-recorder.js";
import { InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { ModelCost } from "../../../src/models/cost.js";
import { ModelProvider } from "../../../src/models/index.js";
import { OpenAiCompatibleEmbeddingsDriver } from "../../../src/models/embeddings/embeddings-drivers.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds, usd } from "../../../src/units/index.js";
import {
  FromResponseProvider,
  OllamaEmbeddingsProvider,
  OpenAiEmbeddingsProvider,
  PartialTableProvider,
  inStepFrame,
  openAiAnswer,
  scripted,
  serviceOver,
} from "./embeddings.fixture.js";

/** One token a text, a vector of one number each: the answer of a request of `count` texts. */
const answerFor = (body: Record<string, unknown> | undefined): Response => {
  const input = (body?.input ?? []) as readonly string[];
  return openAiAnswer(
    input.map(() => [1]),
    input.length,
  );
};

/** A fetch that answers every request with one vector and one token per text. */
function perTextServer() {
  const seen: (readonly string[])[] = [];
  const fetch = (_url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    seen.push(body.input as string[]);
    return Promise.resolve(answerFor(body));
  };
  return { fetch, seen };
}

/** $1 a token: a budget of dollars is a budget of tokens; the driver's `maxBatchSize` splits into requests of 100. */
@ModelProvider({
  name: "pricey-embeddings-provider",
  description: "A dollar a token",
  driver: OpenAiCompatibleEmbeddingsDriver({
    baseUrl: "https://pricey.test/v1",
    maxBatchSize: 100,
  }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices({
    "pricey-model": { inputPerMillion: usd(1_000_000), outputPerMillion: usd(0) },
  }),
})
class PriceyProvider {}

/** `count` texts of one byte each: a request's worst case is its count of texts in tokens. */
const texts = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => String(at % 10));

describe("#1519 AC2: batches inputs, records ledger spend & enforces @Budget", () => {
  it("250 texts with no maxBatchSize go as one request, charged its exact tokens and USD (#1732)", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OpenAiEmbeddingsProvider], server.fetch),
    );
    const run = await inStepFrame(() => embeddings.embed("text-embedding-3-small", texts(250)));

    expect(server.seen.map((batch) => batch.length)).toStrictEqual([250]);
    expect(run.value.vectors).toHaveLength(250);
    expect(run.usage.map((record) => record.inputTokens)).toStrictEqual([250]);
    expect(run.usage.every((record) => record.caller === "embeddings:docs-rag")).toBe(true);
    expect(run.value.tokens).toBe(250);
    expect(run.value.costUsd).toBeCloseTo((250 * 0.02) / 1_000_000, 15);
    expect(run.value.usage).toStrictEqual(run.usage);
  });

  it("the driver's maxBatchSize splits the texts; an unpriced local model is 0 USD with its tokens", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OllamaEmbeddingsProvider], server.fetch),
    );
    const run = await inStepFrame(() => embeddings.embedDocuments("nomic-embed-text", texts(5)));

    expect(server.seen.map((batch) => batch.length)).toStrictEqual([2, 2, 1]);
    expect(run.usage.map((record) => [record.costUsd, record.costSource])).toStrictEqual([
      [0, "unpriced"],
      [0, "unpriced"],
      [0, "unpriced"],
    ]);
    expect(run.value.tokens).toBe(5);
  });

  it("each request is written to the ledger, and the request that would exhaust the budget is never sent", async () => {
    const clock = new VirtualClock(new Date("2026-12-13T12:00:00.000Z"));
    const ledger = new InMemoryCostLedgerRepository();
    const record: ExecutionBudgetRecord = {
      budget: { name: "execution-budget" },
      scope: BudgetScope.Execution,
      key: "execution-1",
      maxSpend: 250,
    };
    const meter = new BudgetMeter([record], ledger, clock, 0);
    const server = perTextServer();
    const embeddings = new LiveEmbeddings("docs-rag", serviceOver([PriceyProvider], server.fetch));
    const failure = await inStepFrame(() => embeddings.embed("pricey-model", texts(250)), {
      breachIf: (extra) => meter.breachIf(extra),
      report: (spent) => meter.tally([spent]),
    }).catch((error: unknown) => error);
    await meter.settled().catch(() => undefined);

    // 100 + 100 were sent and charged ($200); the third (worst case 50 → $250) would reach the cap
    expect(failure).toBeInstanceOf(LimitError.Budget);
    // the breach names no path of its own and carries no usage: the records are in the tally
    expect(failure).toMatchObject({ path: [], usage: [] });
    expect(server.seen.map((batch) => batch.length)).toStrictEqual([100, 100]);
  });

  it("the tally of each request reaches the ledger with its exact amount", async () => {
    const clock = new VirtualClock(new Date("2026-12-13T12:00:00.000Z"));
    const ledger = new InMemoryCostLedgerRepository();
    const record: ExecutionBudgetRecord = {
      budget: { name: "execution-budget" },
      scope: BudgetScope.Execution,
      key: "execution-1",
      maxSpend: 1000,
    };
    const meter = new BudgetMeter([record], ledger, clock, 0);
    const server = perTextServer();
    const embeddings = new LiveEmbeddings("docs-rag", serviceOver([PriceyProvider], server.fetch));
    const spec = {
      execution: { tenant: {}, signal: new AbortController().signal },
      step: {},
      services: {
        reportUsage: (spent: Parameters<BudgetMeter["tally"]>[0][number]) => meter.tally([spent]),
        breachIf: (extra: { usd: number; tokens: number }) => meter.breachIf(extra),
      },
    } as never;
    const { runInFrame } = await import("../../../src/flow/context/frame.js");
    await runInFrame(spec, () => embeddings.embed("pricey-model", texts(150)));
    await meter.settled();

    const usage = await ledger.findUsageByCounter(counterOf(record, clock.now()));
    expect(usage).toMatchObject({ spent: 150, tokens: 150 });
    expect(server.seen.map((batch) => batch.length)).toStrictEqual([100, 50]);
  });

  it("a token budget is checked too: a request whose bytes reach the tokens left is not sent", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OllamaEmbeddingsProvider], server.fetch),
    );
    const asked: { usd: number; tokens: number }[] = [];
    const refusal = new Error("tokens");
    const failure = await inStepFrame(() => embeddings.embed("nomic-embed-text", ["héllo", "x"]), {
      breachIf: (extra) => {
        asked.push(extra);
        return refusal as never;
      },
    }).catch((error: unknown) => error);

    expect(failure).toBe(refusal);
    // the worst case of the first request: its UTF-8 bytes (6 + 1) as tokens, 0 USD unpriced
    expect(asked).toStrictEqual([{ usd: 0, tokens: 7 }]);
    expect(server.seen).toHaveLength(0);
  });

  it("an execution already cancelled sends nothing", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OpenAiEmbeddingsProvider], server.fetch),
    );
    const cancel = new AbortController();
    cancel.abort(new Error("cancelled"));
    await expect(
      inStepFrame(() => embeddings.embed("text-embedding-3-small", ["a"]), {
        signal: cancel.signal,
      }),
    ).rejects.toThrow("cancelled");
    expect(server.seen).toHaveLength(0);
  });

  it.each([
    ["a model its provider's table does not price", PartialTableProvider],
    ["a provider priced from answers that carry no cost", FromResponseProvider],
  ])("%s fails closed before any request", async (_name, provider) => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings("docs-rag", serviceOver([provider], server.fetch));
    await expect(
      inStepFrame(() => embeddings.embed("text-embedding-3-small", ["a"])),
    ).rejects.toBeInstanceOf(ConfigError.ModelCost);
    expect(server.seen).toHaveLength(0);
  });

  it("outside a step, a tool call or a @Rag pipeline it fails closed: nothing to bill it to", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OpenAiEmbeddingsProvider], server.fetch),
    );
    await expect(embeddings.embed("text-embedding-3-small", ["a"])).rejects.toBeInstanceOf(
      SpendOutsideStepError,
    );
    expect(server.seen).toHaveLength(0);
  });

  it("an empty list returns no vector and makes no call; texts that are not a list, or bad dimensions, are refused", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OpenAiEmbeddingsProvider], server.fetch),
    );
    const empty = await embeddings.embed("text-embedding-3-small", []);

    expect(empty).toMatchObject({ vectors: [], tokens: 0, costUsd: 0, usage: [] });
    await expect(embeddings.embed("text-embedding-3-small", "a" as never)).rejects.toBeInstanceOf(
      ConfigError.Component,
    );
    await expect(
      embeddings.embed("text-embedding-3-small", ["a"], { dimensions: 0 }),
    ).rejects.toThrow(/rag.invalid-dimensions/);
    expect(server.seen).toHaveLength(0);
  });

  it("a model no embeddings provider serves is [model.unserved-embedding-model]; a gateway with none, a TypeError", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings(
      "docs-rag",
      serviceOver([OllamaEmbeddingsProvider], server.fetch),
    );
    await expect(
      inStepFrame(() => embeddings.embed("text-embedding-3-small", ["a"])),
    ).rejects.toThrow(/model.unserved-embedding-model/);
    await expect(
      inStepFrame(() => new LiveEmbeddings("docs-rag", undefined).embed("m", ["a"])),
    ).rejects.toThrow(/no model gateway for embeddings/);
  });
});

describe("#1519: inside a @Rag pipeline the budget check counts what the pipeline already spent", () => {
  /** A meter with one execution budget of `maxSpend` dollars, its ledger and the counter it writes. */
  function meterOf(maxSpend: number) {
    const clock = new VirtualClock(new Date("2026-12-13T12:00:00.000Z"));
    const ledger = new InMemoryCostLedgerRepository();
    const record: ExecutionBudgetRecord = {
      budget: { name: "execution-budget" },
      scope: BudgetScope.Execution,
      key: "execution-1",
      maxSpend,
    };
    const meter = new BudgetMeter([record], ledger, clock, 0);
    const spentInLedger = async () => {
      await meter.settled();
      return ledger.findUsageByCounter(counterOf(record, clock.now()));
    };
    return { meter, spentInLedger };
  }

  it("a budget that fits two requests' worst case, five requested: the third is refused before it is sent, two are charged", async () => {
    const { meter, spentInLedger } = meterOf(250);
    const server = perTextServer();
    const embeddings = new LiveEmbeddings("docs-rag", serviceOver([PriceyProvider], server.fetch));
    // an index build: the pipeline collects its spend, nothing reaches the meter until it ends
    const read = withEmbeddingSpend(async () => {
      await embeddings.embedDocuments("pricey-model", texts(500));
      return { results: [] };
    });

    const failure = await inStepFrame(
      () => read("q", { topK: 1, signal: new AbortController().signal }),
      {
        breachIf: (extra) => meter.breachIf(extra),
        report: (spent) => meter.tally([spent]),
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LimitError.Budget);
    expect(server.seen.map((batch) => batch.length)).toStrictEqual([100, 100]);
    // the two answered requests, reported to the step as the retrieval failed: $200, 200 tokens
    expect(await spentInLedger()).toMatchObject({ spent: 200, tokens: 200 });
  });

  it("the source's earlier calls in the same pipeline count too: a second call is refused when the first spent the room", async () => {
    const { meter } = meterOf(150);
    const server = perTextServer();
    const embeddings = new LiveEmbeddings("docs-rag", serviceOver([PriceyProvider], server.fetch));
    const asked: number[] = [];
    const read = withEmbeddingSpend(async () => {
      await embeddings.embed("pricey-model", texts(100));
      await embeddings.embed("pricey-model", texts(100));
      return { results: [] };
    });

    const failure = await inStepFrame(
      () => read("q", { topK: 1, signal: new AbortController().signal }),
      {
        breachIf: (extra) => {
          asked.push(extra.usd);
          return meter.breachIf(extra);
        },
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LimitError.Budget);
    // the second call's check holds the first's $100 and its own worst case of $100
    expect(asked).toStrictEqual([100, 200]);
    expect(server.seen).toHaveLength(1);
  });

  it("outside a pipeline each request is tallied as it is made: the check adds nothing pending", async () => {
    const server = perTextServer();
    const embeddings = new LiveEmbeddings("docs-rag", serviceOver([PriceyProvider], server.fetch));
    const asked: { usd: number; tokens: number }[] = [];
    await inStepFrame(() => embeddings.embed("pricey-model", texts(150)), {
      breachIf: (extra) => {
        asked.push(extra);
        return undefined;
      },
    });

    expect(asked).toStrictEqual([
      { usd: 100, tokens: 100 },
      { usd: 50, tokens: 50 },
    ]);
  });
});
