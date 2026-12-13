/**
 * #1551: the resolved retrieval policy and where it shows — its defaults (`rrf` `k = 60`, weights 1 / 1, `min-max`,
 * `language: "simple"`, `cosine`, `candidatesPerArm = max(4 × candidates, 40)`), the #1519 shorthand, the config
 * entry (`describe`, `configHash`) and the embedding use a dense arm is (`ragEmbeddingsOf`: keys at start, the
 * manifest's slot). A `@Rag` that declares nothing has no retrieval entry: 0.1.2 configs and hashes do not move.
 */
import { describe, expect, it } from "vitest";
import {
  defaultCandidatesPerArm,
  declaresRetrieval,
  denseArmOf,
  effectiveCandidateTopK,
  resolvedFusionOf,
  resolvedRetrievalOf,
} from "../../src/rag/retrieval-policy.js";
import { Rag, RagReranker, RagScope, RagSource, type RagRetrieval } from "../../src/rag/index.js";
import { ragEmbeddingsOf, ragSettings, retrievalOf } from "../../src/components/rag.js";
import { retrievalText } from "../../src/describe/rag-text.js";
import { retrievalTraceOf } from "../../src/components/rag-wiring.js";
import type { Class } from "../../src/components/injection.js";

const DENSE = { embeddingModel: "m", dimensions: 8 };

describe("#1551: the resolved policy", () => {
  it("nothing declared is lexical, in the simple language, the backend's own ranking", () => {
    expect(resolvedRetrievalOf({ topK: 3 })).toStrictEqual({
      mode: "lexical",
      lexical: { language: "simple" },
    });
    expect(declaresRetrieval({ topK: 3 })).toBe(false);
  });

  it("the #1519 shorthand is a dense retrieval by cosine; dimensions kept only when named", () => {
    expect(resolvedRetrievalOf({ topK: 3, embeddingModel: "m", dimensions: 8 })).toStrictEqual({
      mode: "dense",
      dense: { embeddingModel: "m", dimensions: 8, similarity: "cosine" },
    });
    expect(resolvedRetrievalOf({ topK: 3, embeddingModel: "m" })).toStrictEqual({
      mode: "dense",
      dense: { embeddingModel: "m", similarity: "cosine" },
    });
    expect(declaresRetrieval({ topK: 3, embeddingModel: "m" })).toBe(true);
  });

  it("a lexical one keeps its kind and language; `true` is the defaults", () => {
    expect(
      resolvedRetrievalOf({
        topK: 3,
        retrieval: { mode: "lexical", lexical: { kind: "bm25", language: "english" } },
      }),
    ).toStrictEqual({ mode: "lexical", lexical: { kind: "bm25", language: "english" } });
    expect(
      resolvedRetrievalOf({ topK: 3, retrieval: { mode: "lexical", lexical: true } }),
    ).toStrictEqual({
      mode: "lexical",
      lexical: { language: "simple" },
    });
    expect(declaresRetrieval({ topK: 3, retrieval: { mode: "lexical" } })).toBe(true);
  });

  it("a dense one keeps its similarity", () => {
    expect(
      resolvedRetrievalOf({
        topK: 3,
        retrieval: { mode: "dense", dense: { ...DENSE, similarity: "l2" } },
      }),
    ).toStrictEqual({
      mode: "dense",
      dense: { embeddingModel: "m", dimensions: 8, similarity: "l2" },
    });
  });

  it("a hybrid one: rrf k 60 weights 1 / 1 and max(4 × candidates, 40) per arm by default", () => {
    expect(
      resolvedRetrievalOf({ topK: 3, retrieval: { mode: "hybrid", dense: DENSE } }),
    ).toStrictEqual({
      mode: "hybrid",
      lexical: { language: "simple" },
      dense: { embeddingModel: "m", dimensions: 8, similarity: "cosine" },
      fusion: { strategy: "rrf", k: 60, weights: { lexical: 1, dense: 1 } },
      candidatesPerArm: 40,
    });
    expect(
      resolvedRetrievalOf({ topK: 3, candidates: 30, retrieval: { mode: "hybrid", dense: DENSE } }),
    ).toMatchObject({ candidatesPerArm: 120 });
    expect(
      resolvedRetrievalOf({
        topK: 3,
        retrieval: { mode: "hybrid", dense: DENSE, candidatesPerArm: 9 },
      }),
    ).toMatchObject({ candidatesPerArm: 9 });
  });

  it("the fusion's defaults: rrf's k and each weight alone, weighted's min-max", () => {
    expect(resolvedFusionOf(undefined)).toStrictEqual({
      strategy: "rrf",
      k: 60,
      weights: { lexical: 1, dense: 1 },
    });
    expect(resolvedFusionOf({ strategy: "rrf", k: 10, weights: { dense: 2 } })).toStrictEqual({
      strategy: "rrf",
      k: 10,
      weights: { lexical: 1, dense: 2 },
    });
    expect(resolvedFusionOf({ strategy: "rrf", weights: { lexical: 0 } })).toStrictEqual({
      strategy: "rrf",
      k: 60,
      weights: { lexical: 0, dense: 1 },
    });
    expect(
      resolvedFusionOf({ strategy: "weighted", weights: { lexical: 2, dense: 3 } }),
    ).toStrictEqual({
      strategy: "weighted",
      weights: { lexical: 2, dense: 3 },
      normalization: "min-max",
    });
    expect(
      resolvedFusionOf({
        strategy: "weighted",
        weights: { lexical: 2, dense: 3 },
        normalization: "rank",
      }),
    ).toMatchObject({ normalization: "rank" });
  });

  it("candidates: the reranker's, else topK; at least 40 per arm", () => {
    expect(effectiveCandidateTopK({ topK: 3 })).toBe(3);
    expect(effectiveCandidateTopK({ topK: 3, candidates: 20 })).toBe(20);
    expect(defaultCandidatesPerArm({ topK: 10 })).toBe(40);
    expect(defaultCandidatesPerArm({ topK: 11 })).toBe(44);
    expect(defaultCandidatesPerArm({ topK: 9 })).toBe(40);
  });

  it("the dense arm of a policy; none for a lexical one", () => {
    expect(denseArmOf(resolvedRetrievalOf({ topK: 1 }))).toBeUndefined();
    expect(denseArmOf(resolvedRetrievalOf({ topK: 1, embeddingModel: "m" }))).toStrictEqual({
      embeddingModel: "m",
      similarity: "cosine",
    });
  });
});

class Empty extends RagSource {
  protected override retrieve(): RagRetrieval {
    return { results: [] };
  }
}

@RagReranker({ name: "docs-reranker", description: "Reranks", candidates: 20, model: "m" })
class DocsReranker {}

const ragOf = (options: Record<string, unknown>): Class => {
  @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Tenant, topK: 4, ...options })
  class DocsRag extends Empty {}
  return DocsRag;
};

describe("#1551: the config entry, describe and the embedding use", () => {
  it("a @Rag that declares nothing has no retrieval entry; a declared one its resolved policy", () => {
    const [plain, hybrid] = ragSettings({
      rag: [
        ragOf({}),
        ragOf({ retrieval: { mode: "hybrid", dense: DENSE }, reranker: DocsReranker }),
      ],
    } as never);
    expect(plain).toStrictEqual({ name: "docs-rag", topK: 4, scope: RagScope.Tenant });
    expect(hybrid).toMatchObject({
      embedding: { model: "m", dimensions: 8 },
      retrieval: { mode: "hybrid", candidatesPerArm: 80, fusion: { strategy: "rrf", k: 60 } },
    });
  });

  it("retrievalOf counts the reranker's candidates", () => {
    expect(retrievalOf(ragOf({ retrieval: { mode: "hybrid", dense: DENSE } }))).toMatchObject({
      candidatesPerArm: 40,
    });
    expect(
      retrievalOf(ragOf({ retrieval: { mode: "hybrid", dense: DENSE }, reranker: DocsReranker })),
    ).toMatchObject({
      candidatesPerArm: 80,
    });
  });

  it("describe prints the mode, a hybrid one's fusion and candidates per arm", () => {
    expect(retrievalText(undefined)).toBe("");
    expect(retrievalText({ mode: "dense" })).toBe(", retrieves dense");
    expect(
      retrievalText({
        mode: "hybrid",
        fusion: { strategy: "rrf", k: 60, weights: { lexical: 1, dense: 2 } },
        candidatesPerArm: 40,
      }),
    ).toBe(", retrieves hybrid (rrf k 60, lexical 1 / dense 2, 40 per arm)");
    expect(
      retrievalText({
        mode: "hybrid",
        fusion: { strategy: "weighted", normalization: "rank", weights: { lexical: 1, dense: 1 } },
        candidatesPerArm: 9,
      }),
    ).toBe(", retrieves hybrid (weighted rank, lexical 1 / dense 1, 9 per arm)");
  });

  it("a dense arm is an embedding use, by its model and dimensions; the shorthand too", () => {
    expect(ragEmbeddingsOf([ragOf({ retrieval: { mode: "hybrid", dense: DENSE } })])).toStrictEqual(
      [{ name: "docs-rag", model: "m", dimensions: 8 }],
    );
    expect(
      ragEmbeddingsOf([ragOf({ retrieval: { mode: "dense", dense: { embeddingModel: "e" } } })]),
    ).toStrictEqual([{ name: "docs-rag", model: "e" }]);
    expect(ragEmbeddingsOf([ragOf({ embeddingModel: "s", dimensions: 3 })])).toStrictEqual([
      { name: "docs-rag", model: "s", dimensions: 3 },
    ]);
    expect(ragEmbeddingsOf([ragOf({ retrieval: { mode: "lexical" } })])).toStrictEqual([]);
    // a JS caller's malformed dense arm names no model: assembly reports it
    expect(ragEmbeddingsOf([ragOf({ retrieval: { mode: "dense", dense: null } })])).toStrictEqual(
      [],
    );
  });

  it("a search's record says the mode, and a hybrid one's fusion", () => {
    expect(retrievalTraceOf(resolvedRetrievalOf({ topK: 1, embeddingModel: "m" }))).toStrictEqual({
      retrievalMode: "dense",
    });
    expect(
      retrievalTraceOf(
        resolvedRetrievalOf({
          topK: 1,
          retrieval: {
            mode: "hybrid",
            dense: DENSE,
            fusion: { strategy: "weighted", weights: { lexical: 1, dense: 1 } },
          },
        }),
      ),
    ).toStrictEqual({ retrievalMode: "hybrid", fusion: "weighted" });
  });
});
