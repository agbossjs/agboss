/**
 * #1551: how the core wires a @Rag's retrieval — its wiring (none without a declared retrieval, the reranker's
 * candidates, the provider it names, the container's `Embeddings`), which read it takes (the source's arms only
 * when it has them and no stand-in replaces it), what an index build is given, and what a runtime and a context
 * source carry for the records.
 */
import { describe, expect, it } from "vitest";
import { Rag, RagReranker, RagScope, RagSource } from "../../src/rag/index.js";
import type {
  RagArmRetrievals,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieval,
  RagRetrieveOptions,
} from "../../src/rag/types.js";
import { retrieveArmsOf } from "../../src/rag/rag-source.js";
import { contextSources, ragMeta } from "../../src/components/rag.js";
import {
  buildRagRuntime,
  indexWithEmbeddingSpend,
  knowledgeIndexOf,
  knowledgeRetrieveOf,
} from "../../src/components/rag-retrieval.js";
import { retrievalWiringOf } from "../../src/components/rag-wiring.js";
import { Embeddings } from "../../src/components/embeddings.js";
import { MockEmbeddings } from "../../src/testing/mock-embeddings.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { testFrame } from "../helpers/frame.js";
import type { WorkflowServices } from "../../src/workflow.js";
import type { Class } from "../../src/components/injection.js";
import { usd } from "../../src/units/index.js";

const signal = new AbortController().signal;
const services: WorkflowServices = {
  router: (name) => ({ name, route: () => Promise.reject(new Error("unused")) }),
};
const DENSE = { embeddingModel: "m", dimensions: 2 };

/** A source that records its reads and index builds; with `arms`, its arms too. */
class Recording extends RagSource {
  static readonly capabilities = { lexical: ["bm25"], dense: true, metadataFilter: false } as const;
  readonly asked: { readonly call: string; readonly options: unknown }[] = [];

  protected override retrieve(_q: string, options: RagRetrieveOptions): RagRetrieval {
    this.asked.push({ call: "retrieve", options });
    return { results: [{ id: "r#0", source: "r", text: "r" }] };
  }

  protected override index(options: RagIndexOptions): RagIndexReport {
    this.asked.push({ call: "index", options });
    return { documents: 1, chunks: 1, skipped: 0, costUsd: usd(0) };
  }
}

class WithArms extends Recording {
  protected override retrieveArms(_q: string, options: RagRetrieveOptions): RagArmRetrievals {
    this.asked.push({ call: "arms", options });
    return { lexical: { results: [] }, dense: { results: [] } };
  }
}

class EmbeddingsProvider {
  readonly provides = "embeddings";
}

@RagReranker({ name: "docs-reranker", description: "Reranks", candidates: 30, model: "m" })
class DocsReranker {}

const ragOf = (options: Record<string, unknown>, base: typeof Recording = Recording) => {
  @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Shared, topK: 2, ...options })
  class DocsRag extends base {}
  return DocsRag;
};

const mock = () => new MockEmbeddings(new Map([["m", () => [1, 0]]]));
const instanceWith = (embeddings: unknown) => (cls: Class) => {
  if (cls === Embeddings) return embeddings;
  throw new Error(`no ${cls.name}`);
};
const inFrame = <T>(work: () => Promise<T>) => runInFrame(testFrame(), work);

describe("#1551: a @Rag's wiring", () => {
  it("none for a @Rag that declares no retrieval", () => {
    const cls = ragOf({});
    expect(
      retrievalWiringOf(ragMeta(cls), new cls(), instanceWith(mock()), services),
    ).toBeUndefined();
  });

  it("the policy counts the reranker's candidates; the provider it names; its capabilities", () => {
    const plain = ragOf({ retrieval: { mode: "hybrid", dense: DENSE } });
    const reranked = ragOf({
      retrieval: { mode: "hybrid", dense: DENSE },
      reranker: DocsReranker,
      embeddingProvider: EmbeddingsProvider,
    });
    const one = retrievalWiringOf(ragMeta(plain), new plain(), instanceWith(mock()), services);
    const two = retrievalWiringOf(
      ragMeta(reranked),
      new reranked(),
      instanceWith(mock()),
      services,
    );
    expect(one?.policy).toMatchObject({ candidatesPerArm: 40 });
    expect(one && "modelProvider" in one).toBe(false);
    expect(two?.policy).toMatchObject({ candidatesPerArm: 120 });
    expect(two?.modelProvider).toBe(EmbeddingsProvider);
    expect(two?.capabilities).toBe(Recording.capabilities);
  });

  it("the container's Embeddings, asked once; something else is refused", () => {
    const cls = ragOf({ embeddingModel: "m", dimensions: 2 });
    const given = mock();
    let asked = 0;
    const wiring = retrievalWiringOf(
      ragMeta(cls),
      new cls(),
      (dep) => {
        asked += 1;
        return instanceWith(given)(dep);
      },
      services,
    );
    expect(wiring?.embeddings()).toBe(given);
    expect(wiring?.embeddings()).toBe(given);
    expect(asked).toBe(1);
    const odd = retrievalWiringOf(ragMeta(cls), new cls(), instanceWith({}), services);
    expect(() => odd?.embeddings()).toThrow(
      "@Rag docs-rag: the container's Embeddings is no Embeddings",
    );
  });
});

describe("#1551: which read the pipeline takes", () => {
  const retrieveWith = (
    cls: ReturnType<typeof ragOf>,
    source: Recording,
    fetch?: (q: string, o: RagRetrieveOptions<unknown>) => Promise<RagRetrieval>,
  ) => {
    const meta = ragMeta(cls);
    const wiring = retrievalWiringOf(meta, source, instanceWith(mock()), services);
    return knowledgeRetrieveOf(
      meta,
      source,
      undefined,
      services,
      fetch && { retrieve: fetch },
      wiring,
    );
  };

  it("a source with arms and no stand-in: its arms", async () => {
    const cls = ragOf({ retrieval: { mode: "hybrid", dense: DENSE } }, WithArms);
    const source = new cls();
    await inFrame(() => retrieveWith(cls, source)("q", { topK: 2, signal }));
    expect(source.asked.map((one) => one.call)).toStrictEqual(["arms"]);
  });

  it("a stand-in replaces the arms too: the test's documents are read", async () => {
    const cls = ragOf({ retrieval: { mode: "hybrid", dense: DENSE } }, WithArms);
    const source = new cls();
    const fetched: unknown[] = [];
    await inFrame(() =>
      retrieveWith(cls, source, (_q, options) => {
        fetched.push(options.queryVector);
        return Promise.resolve({ results: [] });
      })("q", { topK: 2, signal }),
    );
    expect(source.asked).toStrictEqual([]);
    expect(fetched).toStrictEqual([Float32Array.from([1, 0])]);
  });

  it("a source without arms is read as it is", async () => {
    const cls = ragOf({ retrieval: { mode: "hybrid", dense: DENSE } });
    const source = new cls();
    await inFrame(() => retrieveWith(cls, source)("q", { topK: 2, signal }));
    expect(source.asked.map((one) => one.call)).toStrictEqual(["retrieve"]);
  });

  it("the core's way into the arms fails closed on a source that has none", async () => {
    await expect(retrieveArmsOf(new Recording(), "q", { topK: 1, signal })).rejects.toThrow(
      "[rag.unsupported-capability] Recording has no retrieveArms to fuse and no native fusion",
    );
  });
});

describe("#1551: what an index build is given", () => {
  it("a lexical policy: the policy, no embedDocuments", async () => {
    const cls = ragOf({ retrieval: { mode: "lexical" } });
    const source = new cls();
    const wiring = retrievalWiringOf(ragMeta(cls), source, instanceWith(mock()), services);
    await indexWithEmbeddingSpend(source, { signal }, wiring);
    expect(source.asked).toStrictEqual([
      {
        call: "index",
        options: { signal, retrieval: { mode: "lexical", lexical: { language: "simple" } } },
      },
    ]);
  });

  it("a dense arm: embedDocuments with its model, dimensions and named provider, only when named", async () => {
    const asked: unknown[] = [];
    const spy = Object.assign(Object.create(mock()) as MockEmbeddings, {
      embedDocuments: (model: string, texts: readonly string[], options: unknown) => {
        asked.push([model, texts, options]);
        return mock().embedDocuments(model, texts);
      },
    });
    for (const options of [
      { embeddingModel: "m", dimensions: 2, embeddingProvider: EmbeddingsProvider },
      { embeddingModel: "m" },
    ]) {
      const cls = ragOf(options);
      const source = new cls();
      const index = knowledgeIndexOf(ragMeta(cls), source, instanceWith(spy), services);
      await index({ signal });
      const given = source.asked[0]?.options as RagIndexOptions;
      expect(given.retrieval?.mode).toBe("dense");
      await given.embedDocuments?.(["a"]);
    }
    expect(asked).toStrictEqual([
      ["m", ["a"], { signal, dimensions: 2, modelProvider: EmbeddingsProvider }],
      ["m", ["a"], { signal }],
    ]);
  });
});

describe("#1551: what a runtime and a context source carry for the records", () => {
  it("a declared retrieval's trace; none for one that declares nothing", () => {
    const declared = ragOf({ retrieval: { mode: "hybrid", dense: DENSE } });
    const plain = ragOf({});
    const runtimeOf = (cls: ReturnType<typeof ragOf>) =>
      buildRagRuntime(ragMeta(cls), new cls(), instanceWith(mock()), services, {});
    const hybrid = runtimeOf(declared);
    const lexical = runtimeOf(plain);
    expect(hybrid.retrieval).toStrictEqual({ retrievalMode: "hybrid", fusion: "rrf" });
    expect("retrieval" in lexical).toBe(false);
    const sources = contextSources([{ name: "a-agent", rag: [declared, plain] } as never], (cls) =>
      cls === declared ? hybrid : lexical,
    ).get("a-agent");
    expect(sources?.map((one) => one.retrieval)).toStrictEqual([
      { retrievalMode: "hybrid", fusion: "rrf" },
      undefined,
    ]);
    expect(sources && "retrieval" in (sources[1] ?? {})).toBe(false);
  });
});
