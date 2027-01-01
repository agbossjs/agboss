/**
 * #1551: `CompositeHybridRagSource` on its own, over recording parts — the parts it takes, what each arm is told
 * (the lexical part never the vector or the hybrid policy, each part its own arm), the arm limits checked per call,
 * the index options and joined report, an erasure refused before anything changes, both parts closed.
 */
import { describe, expect, it } from "vitest";
import { CompositeHybridRagSource, RagSource, type RagCapabilities } from "../../src/rag/index.js";
import { deleteScopeOf, indexOf, retrieveArmsOf, retrieveOf } from "../../src/rag/rag-source.js";
import {
  resolvedRetrievalOf,
  type ResolvedRagRetrievalPolicy,
} from "../../src/rag/retrieval-policy.js";
import {
  RagScope,
  type RagDeleteOptions,
  type RagIndexOptions,
  type RagIndexReport,
  type RagRetrieval,
  type RagRetrieveOptions,
} from "../../src/rag/types.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { usd } from "../../src/units/index.js";

const signal = new AbortController().signal;
const vector = Float32Array.from([1, 0]);

/** What a part was asked, in order. */
interface Asked {
  readonly part: string;
  readonly call: string;
  readonly options: unknown;
}

/** A part of `name` and `capabilities`: answers `answer`, reports `report`, records every call in `asked`. */
function partOf(
  name: string,
  capabilities: RagCapabilities,
  asked: Asked[],
  answer: RagRetrieval,
  report?: RagIndexReport,
  erases = true,
): RagSource {
  class Part extends RagSource {
    static override readonly name = name;
    static readonly capabilities = capabilities;
    protected override retrieve(_q: string, options: RagRetrieveOptions): RagRetrieval {
      asked.push({ part: name, call: "retrieve", options });
      return answer;
    }
    onDestroy(): void {
      asked.push({ part: name, call: "close", options: undefined });
    }
  }
  if (report !== undefined)
    Object.defineProperty(Part.prototype, "isEmpty", { value: () => false });
  if (report !== undefined)
    Object.defineProperty(Part.prototype, "index", {
      value(options: RagIndexOptions) {
        asked.push({ part: name, call: "index", options });
        return report;
      },
    });
  if (erases)
    Object.defineProperty(Part.prototype, "deleteScope", {
      value(options: RagDeleteOptions) {
        asked.push({ part: name, call: "delete", options });
        return 2;
      },
    });
  return new Part();
}

const WORDS: RagCapabilities = { lexical: ["bm25"], dense: false, metadataFilter: false };
const VECTORS: RagCapabilities = {
  lexical: [],
  dense: { maxDimensions: 4, similarities: ["cosine"] },
  metadataFilter: false,
};
const r = (id: string) => ({ id, source: id, text: id });

/** A composite over recording parts, its calls listed. */
function composite(
  answers: { lexical?: RagRetrieval; dense?: RagRetrieval } = {},
  reports: { lexical?: RagIndexReport; dense?: RagIndexReport } = {},
  erases: { lexical?: boolean; dense?: boolean } = {},
) {
  const asked: Asked[] = [];
  const source = new CompositeHybridRagSource({
    lexical: partOf(
      "Words",
      WORDS,
      asked,
      answers.lexical ?? { results: [r("w")] },
      reports.lexical,
      erases.lexical,
    ),
    dense: partOf(
      "Vectors",
      VECTORS,
      asked,
      answers.dense ?? { results: [r("v")] },
      reports.dense,
      erases.dense,
    ),
  });
  return { source, asked };
}

const HYBRID = resolvedRetrievalOf({
  topK: 2,
  retrieval: {
    mode: "hybrid",
    lexical: { kind: "bm25" },
    dense: { embeddingModel: "m", dimensions: 4 },
    candidatesPerArm: 6,
  },
});
const DENSE = resolvedRetrievalOf({
  topK: 2,
  retrieval: { mode: "dense", dense: { embeddingModel: "m", dimensions: 4 } },
});
const LEXICAL = resolvedRetrievalOf({
  topK: 2,
  retrieval: { mode: "lexical", lexical: { kind: "bm25" } },
});
const scope = { tenantId: "t", scopeId: "s" };

const optionsOf = (asked: readonly Asked[], part: string) =>
  asked.filter((one) => one.part === part).map((one) => one.options);

describe("#1551: the parts it takes", () => {
  it("two RagSource instances, words in the lexical one, vectors in the dense one — else refused at construction", () => {
    const asked: Asked[] = [];
    const words = partOf("Words", WORDS, asked, { results: [] });
    const vectors = partOf("Vectors", VECTORS, asked, { results: [] });
    expect(() => new CompositeHybridRagSource({ lexical: {} as never, dense: vectors })).toThrow(
      new ConfigError.Component({
        message: "CompositeHybridRagSource takes two RagSource instances: { lexical, dense }",
      }),
    );
    expect(() => new CompositeHybridRagSource({ lexical: words, dense: {} as never })).toThrow(
      ConfigError.Component,
    );
    expect(() => new CompositeHybridRagSource({ lexical: vectors, dense: vectors })).toThrow(
      ConfigError.Component,
    );
    expect(() => new CompositeHybridRagSource({ lexical: vectors, dense: vectors })).toThrow(
      "[rag.unsupported-capability] CompositeHybridRagSource: its lexical part Vectors retrieves no words",
    );
    expect(() => new CompositeHybridRagSource({ lexical: words, dense: words })).toThrow(
      "[rag.unsupported-capability] CompositeHybridRagSource: its dense part Words holds no vectors",
    );
    expect(new CompositeHybridRagSource({ lexical: words, dense: vectors })).toBeInstanceOf(
      RagSource,
    );
  });
});

describe("#1551: what each arm is told", () => {
  it("no policy, or a lexical one: the lexical part only, never a vector; the lexical arm only when declared", async () => {
    const { source, asked } = composite();
    await retrieveOf(source, "q", { topK: 2, signal, ...scope, queryVector: vector });
    await retrieveOf(source, "q", { topK: 2, signal, ...scope, retrieval: LEXICAL });
    expect(optionsOf(asked, "Words")).toStrictEqual([
      { topK: 2, signal, ...scope },
      { topK: 2, signal, ...scope, retrieval: LEXICAL },
    ]);
    expect(optionsOf(asked, "Vectors")).toStrictEqual([]);
  });

  it("a dense policy: the dense part only, with the vector and its own arm", async () => {
    const { source, asked } = composite();
    const found = await retrieveOf(source, "q", {
      topK: 2,
      signal,
      ...scope,
      retrieval: DENSE,
      queryVector: vector,
    });
    expect(found.results).toStrictEqual([r("v")]);
    expect(optionsOf(asked, "Vectors")).toStrictEqual([
      { topK: 2, signal, ...scope, retrieval: DENSE, queryVector: vector },
    ]);
    expect(optionsOf(asked, "Words")).toStrictEqual([]);
  });

  it("the arms: each part its own arm for the same scope; the lexical part without the vector", async () => {
    const { source, asked } = composite();
    const arms = await retrieveArmsOf(source, "q", {
      topK: 6,
      signal,
      ...scope,
      retrieval: HYBRID,
      queryVector: vector,
    });
    expect(arms).toStrictEqual({ lexical: { results: [r("w")] }, dense: { results: [r("v")] } });
    if (HYBRID.mode !== "hybrid") throw new Error("hybrid");
    expect(optionsOf(asked, "Words")).toStrictEqual([
      { topK: 6, signal, ...scope, retrieval: { mode: "lexical", lexical: HYBRID.lexical } },
    ]);
    expect(optionsOf(asked, "Vectors")).toStrictEqual([
      {
        topK: 6,
        signal,
        ...scope,
        queryVector: vector,
        retrieval: { mode: "dense", dense: HYBRID.dense },
      },
    ]);
  });

  it("the arms need a hybrid policy", async () => {
    const { source, asked } = composite();
    for (const retrieval of [undefined, DENSE])
      await expect(
        retrieveArmsOf(source, "q", {
          topK: 2,
          signal,
          ...(retrieval === undefined ? {} : { retrieval }),
        }),
      ).rejects.toThrow(
        "[rag.unsupported-capability] CompositeHybridRagSource.retrieveArms: a hybrid retrieval policy is needed",
      );
    expect(asked).toStrictEqual([]);
  });

  it("a hybrid policy called directly: both arms over max(candidatesPerArm, topK), fused to topK, their spend added", async () => {
    const { source, asked } = composite({
      lexical: { results: [r("a"), r("b")], costUsd: usd(1) },
      dense: { results: [r("b")], costUsd: usd(2), tokens: 3 },
    });
    const found = await retrieveOf(source, "q", {
      topK: 1,
      signal,
      retrieval: HYBRID,
      queryVector: vector,
    });
    expect(found).toStrictEqual({
      results: [{ ...r("b"), score: 1 / 62 + 1 / 61 }],
      costUsd: 3,
      tokens: 3,
    });
    expect(asked.map((one) => (one.options as { topK: number }).topK)).toStrictEqual([6, 6]);
    await retrieveOf(source, "q", { topK: 9, signal, retrieval: HYBRID, queryVector: vector });
    expect(asked.slice(2).map((one) => (one.options as { topK: number }).topK)).toStrictEqual([
      9, 9,
    ]);
    const lexicalTokens = composite({
      lexical: { results: [], tokens: 2 },
      dense: { results: [] },
    });
    expect(
      await retrieveOf(lexicalTokens.source, "q", {
        topK: 1,
        signal,
        retrieval: HYBRID,
        queryVector: vector,
      }),
    ).toStrictEqual({ results: [], tokens: 2 });
    const free = composite();
    expect(
      await retrieveOf(free.source, "q", {
        topK: 2,
        signal,
        retrieval: HYBRID,
        queryVector: vector,
      }),
    ).toStrictEqual({
      results: [
        { ...r("v"), score: 1 / 61 },
        { ...r("w"), score: 1 / 61 },
      ],
    });
  });
});

describe("#1551: each arm's limits, on every call", () => {
  const policy = (
    dense: Record<string, unknown>,
    lexical: Record<string, unknown> = {},
  ): ResolvedRagRetrievalPolicy =>
    resolvedRetrievalOf({
      topK: 2,
      retrieval: {
        mode: "hybrid",
        lexical,
        dense: { embeddingModel: "m", dimensions: 4, ...dense },
      } as never,
    });

  it("a lexical kind its lexical part does not rank by", async () => {
    const { source, asked } = composite();
    await expect(
      retrieveArmsOf(source, "q", {
        topK: 2,
        signal,
        retrieval: policy({}, { kind: "full-text" }),
        queryVector: vector,
      }),
    ).rejects.toThrow(
      "[rag.unsupported-capability] CompositeHybridRagSource: its lexical part Words: it does not rank by full-text",
    );
    expect(asked.filter((one) => one.part === "Words")).toStrictEqual([]);
  });

  it("a vector length or similarity its dense part does not hold", async () => {
    const { source, asked } = composite();
    await expect(
      retrieveArmsOf(source, "q", {
        topK: 2,
        signal,
        retrieval: policy({ dimensions: 5 }),
        queryVector: vector,
      }),
    ).rejects.toThrow(
      "[rag.unsupported-capability] CompositeHybridRagSource: its dense part Vectors: it holds vectors of at most 4 dimensions, not 5",
    );
    await expect(
      retrieveArmsOf(source, "q", {
        topK: 2,
        signal,
        retrieval: policy({ similarity: "dot" }),
        queryVector: vector,
      }),
    ).rejects.toThrow(
      "[rag.unsupported-capability] CompositeHybridRagSource: its dense part Vectors: it does not compare by dot",
    );
    expect(asked.filter((one) => one.part === "Vectors")).toStrictEqual([]);
  });

  it("a dense arm without the query's vector", async () => {
    const { source, asked } = composite();
    await expect(retrieveOf(source, "q", { topK: 2, signal, retrieval: DENSE })).rejects.toThrow(
      "[rag.unsupported-capability] CompositeHybridRagSource: a dense retrieval without the query's vector",
    );
    expect(asked).toStrictEqual([]);
  });
});

describe("#1551: the index of both parts", () => {
  const embedDocuments = () =>
    Promise.resolve({ vectors: [], tokens: 0, costUsd: usd(0), usage: [] });

  it("words without vectors or the hybrid policy, vectors with embedDocuments and the dense arm; the scope as given", async () => {
    const { source, asked } = composite(
      {},
      {
        lexical: { documents: 3, chunks: 4, skipped: 1, costUsd: usd(0) },
        dense: { documents: 3, chunks: 3, skipped: 2, costUsd: usd(0.5), tokens: 7 },
      },
    );
    if (HYBRID.mode !== "hybrid") throw new Error("hybrid");
    const report = await indexOf(source, {
      ...scope,
      scope: RagScope.Owner,
      signal,
      retrieval: HYBRID,
      embedDocuments,
    });
    expect(optionsOf(asked, "Words")).toStrictEqual([
      {
        ...scope,
        scope: RagScope.Owner,
        signal,
        retrieval: { mode: "lexical", lexical: HYBRID.lexical },
      },
    ]);
    expect(optionsOf(asked, "Vectors")).toStrictEqual([
      {
        ...scope,
        scope: RagScope.Owner,
        signal,
        embedDocuments,
        retrieval: { mode: "dense", dense: HYBRID.dense },
      },
    ]);
    expect(report).toStrictEqual({ documents: 3, chunks: 7, skipped: 1, costUsd: 0.5, tokens: 7 });
  });

  it("a shared scope carries no key; no policy, no arm; a dense policy reaches the vectors only", async () => {
    const { source, asked } = composite(
      {},
      {
        lexical: { documents: 1, chunks: 1, skipped: 1 },
        dense: { documents: 2, chunks: 2, skipped: 0, costUsd: usd(1) },
      },
    );
    const report = await indexOf(source, { signal });
    expect(optionsOf(asked, "Words")).toStrictEqual([{ signal }]);
    expect(optionsOf(asked, "Vectors")).toStrictEqual([{ signal }]);
    expect(report).toStrictEqual({ documents: 2, chunks: 3, skipped: 0, costUsd: 1 });
    await indexOf(source, { signal, retrieval: DENSE, embedDocuments });
    expect(optionsOf(asked, "Words").at(-1)).toStrictEqual({ signal });
    expect(optionsOf(asked, "Vectors").at(-1)).toStrictEqual({
      signal,
      embedDocuments,
      retrieval: DENSE,
    });
    await indexOf(source, { signal, retrieval: LEXICAL });
    expect(optionsOf(asked, "Vectors").at(-1)).toStrictEqual({ signal });
  });

  it("parts without an index: an empty report", async () => {
    const { source } = composite();
    expect(await indexOf(source, { signal })).toStrictEqual({
      documents: 0,
      chunks: 0,
      skipped: 0,
      costUsd: 0,
    });
  });
});

describe("#1551: erasure and close", () => {
  it("both parts erase the scope; the count is their sum", async () => {
    const { source, asked } = composite();
    const options = { tenantId: "t", scope: RagScope.Tenant };
    expect(await deleteScopeOf(source, options)).toBe(4);
    expect(asked.map((one) => [one.part, one.call, one.options])).toStrictEqual([
      ["Words", "delete", options],
      ["Vectors", "delete", options],
    ]);
  });

  it.each([
    ["lexical", "Words"],
    ["dense", "Vectors"],
  ] as const)(
    "a %s part that cannot erase refuses the erasure before anything changes",
    async (part, name) => {
      const { source, asked } = composite({}, {}, { [part]: false });
      await expect(
        deleteScopeOf(source, { tenantId: "t", scope: RagScope.Tenant }),
      ).rejects.toThrow(
        `CompositeHybridRagSource: its part ${name} has no deleteScope — an erasure is refused before anything changes`,
      );
      expect(asked).toStrictEqual([]);
    },
  );

  it("closing it closes both parts", async () => {
    const { source, asked } = composite();
    await source.onDestroy();
    expect(asked.map((one) => [one.part, one.call])).toStrictEqual([
      ["Words", "close"],
      ["Vectors", "close"],
    ]);
  });

  it("a part without onDestroy is left as it is", async () => {
    const asked: Asked[] = [];
    class Plain extends RagSource {
      static readonly capabilities = VECTORS;
      protected override retrieve(): RagRetrieval {
        return { results: [] };
      }
    }
    const source = new CompositeHybridRagSource({
      lexical: partOf("Words", WORDS, asked, { results: [] }),
      dense: new Plain(),
    });
    await source.onDestroy();
    expect(asked.map((one) => [one.part, one.call])).toStrictEqual([["Words", "close"]]);
  });
});
