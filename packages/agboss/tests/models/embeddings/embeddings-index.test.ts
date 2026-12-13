/**
 * #1519: `agboss rag index`'s `Embeddings` — the application's embeddings providers over their own connections,
 * a chat provider's key never needed; an application with none has no `embed`. A source's index build charges
 * its report with what its embeddings cost, once.
 */
import { describe, expect, it } from "vitest";
import { indexEmbeddingServicesOf } from "../../../src/components/index-embeddings.js";
import { indexWithEmbeddingSpend } from "../../../src/components/rag-retrieval.js";
import { LiveEmbeddings } from "../../../src/components/embeddings.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { RagSource } from "../../../src/rag/rag-source.js";
import type { RagIndexReport, RagRetrieval } from "../../../src/rag/types.js";
import { KeyedModelProvider } from "../startup-keys/providers.js";
import {
  ENV,
  OpenAiEmbeddingsProvider,
  openAiAnswer,
  present,
  scripted,
  serviceOver,
} from "./embeddings.fixture.js";

describe("#1519: the embeddings of `agboss rag index`", () => {
  it("an application with no embeddings provider has no embed", () => {
    expect(indexEmbeddingServicesOf([KeyedModelProvider], {})).toStrictEqual({});
  });

  it("only the embeddings providers are connected: a chat provider's missing key fails nothing; a missing embeddings key does", () => {
    const services = indexEmbeddingServicesOf([KeyedModelProvider, OpenAiEmbeddingsProvider], ENV);
    expect(present(services.embed).target("text-embedding-3-small")).toStrictEqual({
      model: "text-embedding-3-small",
      modelProvider: "openai-embeddings-provider",
    });
    expect(() => indexEmbeddingServicesOf([OpenAiEmbeddingsProvider], {})).toThrow(
      ConfigError.Environment,
    );
  });

  it("an index build adds its embeddings' tokens and cost to the source's report, once", async () => {
    const stub = scripted([openAiAnswer([[1], [2]], 10)]);
    const services = indexEmbeddingServicesOf([OpenAiEmbeddingsProvider], ENV);
    expect(services.embed).toBeDefined();
    // the CLI's services embed through the providers' own fetch: replaced here by the script
    const embeddings = new LiveEmbeddings("docs-rag", {
      ...present(services.embed),
      call: serviceOver([OpenAiEmbeddingsProvider], stub.fetch).call,
    });
    class IndexedRag extends RagSource {
      protected override retrieve(): RagRetrieval {
        return { results: [] };
      }

      protected override async index(): Promise<RagIndexReport> {
        await embeddings.embedDocuments("text-embedding-3-small", ["a", "b"]);
        return { documents: 2, chunks: 2, skipped: 0, tokens: 1, costUsd: 0 as never };
      }
    }

    const report = await indexWithEmbeddingSpend(new IndexedRag(), {
      signal: new AbortController().signal,
    });

    expect(report).toMatchObject({ documents: 2, tokens: 11, costUsd: (10 * 0.02) / 1_000_000 });
    expect(stub.seen).toHaveLength(1);
  });

  it("a source with no index reports none; one that embedded nothing keeps its own report", async () => {
    class PlainRag extends RagSource {
      protected override retrieve(): RagRetrieval {
        return { results: [] };
      }
    }
    class FreeRag extends PlainRag {
      protected override index(): RagIndexReport {
        return { documents: 1, chunks: 1, skipped: 0 };
      }
    }
    const signal = new AbortController().signal;
    expect(await indexWithEmbeddingSpend(new PlainRag(), { signal })).toBeUndefined();
    expect(await indexWithEmbeddingSpend(new FreeRag(), { signal })).toStrictEqual({
      documents: 1,
      chunks: 1,
      skipped: 0,
    });
  });
});
