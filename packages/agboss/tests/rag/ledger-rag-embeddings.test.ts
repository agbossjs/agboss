/**
 * #1519: a knowledge base's embedding settings as assembly and describe read them, and its embeddings spend
 * joined to its retrieval's and its index report's, once.
 */
import { describe, expect, it } from "vitest";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../src/rag/index.js";
import { ragEmbeddingProvidersOf, ragEmbeddingsOf, ragSettings } from "../../src/components/rag.js";
import { indexWithEmbeddingSpend, withEmbeddingSpend } from "../../src/components/rag-retrieval.js";
import { ragSpendCollector } from "../../src/components/embeddings.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import type { RagIndexReport } from "../../src/rag/types.js";
import { usd } from "../../src/units/index.js";
import { OpenAiEmbeddingsProvider } from "../models/embeddings/embeddings.fixture.js";

const recordOf = (caller: string, inputTokens: number, costUsd: number): UsageRecord => ({
  caller,
  model: "m",
  provider: "p",
  ...ZERO_USAGE,
  inputTokens,
  costUsd: usd(costUsd),
  costSource: CostSource.PriceTable,
});

/** A class that is no `@ModelProvider`. */
class NotAProvider {
  readonly isProvider = false;
}

function ragOf(options: Record<string, unknown>) {
  @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Shared, topK: 2, ...options })
  class DocsRag extends RagSource {
    protected override retrieve(): RagRetrieval {
      return { results: [] };
    }
  }
  return DocsRag;
}

describe("#1519: a @Rag's embedding settings", () => {
  it("its use: name, model, the provider it names and its dimensions, each only when set", () => {
    expect(ragEmbeddingsOf([ragOf({})])).toStrictEqual([]);
    expect(ragEmbeddingsOf([ragOf({ embeddingModel: "m" })])).toStrictEqual([
      { name: "docs-rag", model: "m" },
    ]);
    expect(
      ragEmbeddingsOf([
        ragOf({ embeddingModel: "m", dimensions: 8, embeddingProvider: OpenAiEmbeddingsProvider }),
      ]),
    ).toStrictEqual([
      { name: "docs-rag", model: "m", modelProvider: "openai-embeddings-provider", dimensions: 8 },
    ]);
    // a class that is no provider names none: assembly reports it
    expect(
      ragEmbeddingsOf([ragOf({ embeddingModel: "m", embeddingProvider: NotAProvider })]),
    ).toStrictEqual([{ name: "docs-rag", model: "m" }]);
  });

  it("the providers @Rags name: provider classes only", () => {
    expect(
      ragEmbeddingProvidersOf([
        ragOf({ embeddingModel: "m", embeddingProvider: OpenAiEmbeddingsProvider }),
        ragOf({ embeddingModel: "m", embeddingProvider: NotAProvider }),
        ragOf({}),
      ]),
    ).toStrictEqual([OpenAiEmbeddingsProvider]);
  });

  it("an agent's config entry carries the embedding, its dimensions and provider only when set", () => {
    const entries = ragSettings({
      rag: [
        ragOf({}),
        ragOf({ embeddingModel: "m" }),
        ragOf({ embeddingModel: "m", dimensions: 4, embeddingProvider: OpenAiEmbeddingsProvider }),
      ],
    } as never);
    expect(entries).toStrictEqual([
      { name: "docs-rag", topK: 2, scope: RagScope.Shared },
      {
        name: "docs-rag",
        topK: 2,
        scope: RagScope.Shared,
        embedding: { model: "m" },
        // #1551: the shorthand is a dense retrieval, resolved
        retrieval: { mode: "dense", dense: { embeddingModel: "m", similarity: "cosine" } },
      },
      {
        name: "docs-rag",
        topK: 2,
        scope: RagScope.Shared,
        embedding: { model: "m", dimensions: 4, provider: "openai-embeddings-provider" },
        retrieval: {
          mode: "dense",
          dense: { embeddingModel: "m", dimensions: 4, similarity: "cosine" },
        },
      },
    ]);
  });
});

describe("#1519: the embeddings spend of a retrieval and of an index build", () => {
  const options = { topK: 1, signal: new AbortController().signal };

  it("a retrieval that embedded nothing is as the source gave it", async () => {
    const given = { results: [], costUsd: usd(1) };
    expect(await withEmbeddingSpend(() => Promise.resolve(given))("q", options)).toBe(given);
  });

  it("the source's own records first, then the embeddings' it did not hand on itself, each once", async () => {
    const own = recordOf("search-api", 0, 0.5);
    const shared = recordOf("embeddings:docs", 3, 0.1);
    const fresh = recordOf("embeddings:docs", 4, 0.2);
    const retrieval = await withEmbeddingSpend(() => {
      ragSpendCollector()?.push(shared, fresh);
      return Promise.resolve({ results: [], usage: [own, shared] } as RagRetrieval);
    })("q", options);
    expect((retrieval as { usage?: unknown }).usage).toStrictEqual([own, shared, fresh]);
    const bare = await withEmbeddingSpend(() => {
      ragSpendCollector()?.push(fresh);
      return Promise.resolve({ results: [] });
    })("q", options);
    expect(bare).toStrictEqual({ results: [], usage: [fresh] });
  });

  class Indexed extends RagSource {
    constructor(
      private readonly report: RagIndexReport | undefined,
      private readonly spent: readonly UsageRecord[],
    ) {
      super();
    }

    protected override retrieve(): RagRetrieval {
      return { results: [] };
    }

    protected override index(): RagIndexReport {
      ragSpendCollector()?.push(...this.spent);
      if (this.report === undefined) throw new Error("no report");
      return this.report;
    }
  }

  it("an index report adds the embeddings' tokens and cost to its own; none of its own counts as 0", async () => {
    const spent = [recordOf("e", 3, 0.25), recordOf("e", 4, 0.5)];
    const signal = new AbortController().signal;
    expect(
      await indexWithEmbeddingSpend(
        new Indexed({ documents: 1, chunks: 2, skipped: 0, tokens: 10, costUsd: usd(1) }, spent),
        { signal },
      ),
    ).toStrictEqual({ documents: 1, chunks: 2, skipped: 0, tokens: 17, costUsd: 1.75 });
    expect(
      await indexWithEmbeddingSpend(new Indexed({ documents: 1, chunks: 2, skipped: 0 }, spent), {
        signal,
      }),
    ).toStrictEqual({ documents: 1, chunks: 2, skipped: 0, tokens: 7, costUsd: 0.75 });
    const unchanged = { documents: 1, chunks: 1, skipped: 1 };
    expect(await indexWithEmbeddingSpend(new Indexed(unchanged, []), { signal })).toStrictEqual(
      unchanged,
    );
  });
});
