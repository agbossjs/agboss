/**
 * #1551 AC1: `@Rag({ retrieval })` at assembly — its shape (`[rag.invalid-retrieval]`, `[rag.invalid-dimensions]`),
 * its fusion (`[rag.invalid-fusion]`) and what its source's `static capabilities` serve
 * (`[rag.unsupported-capability]`): a dense or hybrid `@Rag` on a lexical-only source fails closed, never runs
 * lexical-only. A `@Rag` that declares nothing stays lexical, as in 0.1.2.
 */
import { describe, expect, it } from "vitest";
import {
  CompositeHybridRagSource,
  Rag,
  RagReranker,
  RagScope,
  RagSource,
  SqliteFtsRagSource,
  type RagArmRetrievals,
  type RagCapabilities,
  type RagRetrieval,
} from "../../src/rag/index.js";
import { checkRags } from "../../src/rag/rag-checks.js";
import { checkRetrievals } from "../../src/rag/retrieval-checks.js";
import {
  capabilitiesOf,
  DEFAULT_RAG_CAPABILITIES,
  hasRetrieveArms,
} from "../../src/rag/capabilities.js";
import { InMemoryVectorRagSource } from "../../src/testing/in-memory-vector-rag.js";
import type { Class } from "../../src/components/injection.js";

class Custom extends RagSource {
  protected override retrieve(): RagRetrieval {
    return { results: [] };
  }
}

class WithArms extends Custom {
  protected override retrieveArms(): RagArmRetrievals {
    return { lexical: { results: [] }, dense: { results: [] } };
  }
}

/** A source declaring `capabilities`, of a fresh class. */
function declaring(capabilities: unknown, base: Class = Custom): Class {
  const cls = class extends (base as typeof Custom) {};
  Object.defineProperty(cls, "capabilities", { value: capabilities });
  return cls;
}

const POSTGRES_LIKE: RagCapabilities = {
  lexical: ["full-text"],
  dense: { maxDimensions: 4000, similarities: ["cosine"] },
  nativeFusion: ["rrf", "weighted"],
  metadataFilter: true,
};

@RagReranker({ name: "docs-reranker", description: "Reranks", candidates: 30, model: "m" })
class DocsReranker {}

/** A `@Rag` over `base` with the given options. */
function ragOf(options: Record<string, unknown>, base: Class = Custom): Class {
  @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Tenant, topK: 5, ...options })
  class DocsRag extends (base as typeof Custom) {}
  return DocsRag;
}

/** The codes and messages a `@Rag`'s retrieval is refused with; none when it holds. */
function refusalsOf(
  options: Record<string, unknown>,
  base?: Class,
): { code: string; message: string }[] {
  try {
    checkRetrievals([ragOf(options, base)]);
    return [];
  } catch (error) {
    return ((error as { violations?: { code: string; message: string }[] }).violations ?? []).map(
      ({ code, message }) => ({ code, message }),
    );
  }
}

const codesOf = (options: Record<string, unknown>, base?: Class): string[] =>
  refusalsOf(options, base).map((one) => one.code);

const DENSE = { embeddingModel: "text-embedding-3-small", dimensions: 1536 };

describe("#1551 AC1: capabilities of the sources", () => {
  it("SqliteFtsRagSource serves BM25 / full-text only: no vectors, no filter", () => {
    expect(capabilitiesOf(SqliteFtsRagSource)).toStrictEqual({
      lexical: ["bm25", "full-text"],
      dense: false,
      metadataFilter: false,
    });
  });

  it("a custom source that declares none is trusted with lexical, dense and a filter, not with a fusion", () => {
    expect(capabilitiesOf(Custom)).toBe(DEFAULT_RAG_CAPABILITIES);
    expect(DEFAULT_RAG_CAPABILITIES).toStrictEqual({
      lexical: ["bm25", "full-text"],
      dense: true,
      metadataFilter: true,
    });
    expect(Object.isFrozen(DEFAULT_RAG_CAPABILITIES)).toBe(true);
  });

  it("a subclass inherits its base's capabilities; retrieveArms is found on the prototype chain", () => {
    expect(capabilitiesOf(ragOf({}, SqliteFtsRagSource))).toBe(SqliteFtsRagSource.capabilities);
    expect(hasRetrieveArms(WithArms)).toBe(true);
    expect(hasRetrieveArms(ragOf({}, WithArms))).toBe(true);
    expect(hasRetrieveArms(Custom)).toBe(false);
    expect(hasRetrieveArms(CompositeHybridRagSource)).toBe(true);
    expect(hasRetrieveArms({})).toBe(false);
    expect(hasRetrieveArms({ prototype: null })).toBe(false);
  });
});

describe("#1551 AC1: [rag.unsupported-capability]", () => {
  const sqlite = SqliteFtsRagSource;

  it("a hybrid or dense @Rag on SqliteFtsRagSource fails closed, naming the @Rag's class and all it lacks", () => {
    expect(refusalsOf({ retrieval: { mode: "hybrid", dense: DENSE } }, sqlite)).toStrictEqual([
      {
        code: "rag.unsupported-capability",
        message:
          "docs-rag: dense retrieval (by text-embedding-3-small) — DocsRag does not serve it",
      },
      {
        code: "rag.unsupported-capability",
        message:
          "docs-rag: rrf fusion (neither nativeFusion nor retrieveArms) — DocsRag does not serve it",
      },
    ]);
    expect(codesOf({ retrieval: { mode: "dense", dense: DENSE } }, sqlite)).toStrictEqual([
      "rag.unsupported-capability",
    ]);
    // the #1519 shorthand is a dense retrieval too
    expect(codesOf({ embeddingModel: "m", dimensions: 8 }, sqlite)).toStrictEqual([
      "rag.unsupported-capability",
    ]);
  });

  it("0.1.2 @Rags without a retrieval stay lexical on every source", () => {
    expect(codesOf({}, sqlite)).toStrictEqual([]);
    expect(codesOf({ retrieval: { mode: "lexical" } }, sqlite)).toStrictEqual([]);
    expect(
      codesOf({ retrieval: { mode: "lexical", lexical: { kind: "bm25" } } }, sqlite),
    ).toStrictEqual([]);
    expect(codesOf({})).toStrictEqual([]);
  });

  it("a lexical kind, a vector length, a similarity and a fusion the source does not serve", () => {
    const postgres = declaring(POSTGRES_LIKE);
    const hybrid = (extra: Record<string, unknown>) => ({
      retrieval: { mode: "hybrid", dense: { ...DENSE, ...extra } },
    });
    expect(codesOf(hybrid({}), postgres)).toStrictEqual([]);
    expect(
      refusalsOf({ retrieval: { mode: "lexical", lexical: { kind: "bm25" } } }, postgres),
    ).toStrictEqual([
      {
        code: "rag.unsupported-capability",
        message: `docs-rag: lexical retrieval by bm25 — DocsRag does not serve it`,
      },
    ]);
    expect(refusalsOf(hybrid({ dimensions: 4001 }), postgres)[0]?.message).toContain(
      "vectors of 4001 dimensions (at most 4000)",
    );
    expect(codesOf(hybrid({ dimensions: 4000 }), postgres)).toStrictEqual([]);
    expect(refusalsOf(hybrid({ similarity: "dot" }), postgres)[0]?.message).toContain(
      "dot similarity",
    );
    // a backend with a vector ceiling needs the length declared
    expect(refusalsOf({ embeddingModel: "m" }, postgres)[0]?.message).toContain(
      "vectors of an undeclared length (it holds at most 4000: declare dimensions)",
    );
    expect(codesOf({ embeddingModel: "m", dimensions: 8 }, postgres)).toStrictEqual([]);
  });

  it("a fusion needs nativeFusion for its strategy, or retrieveArms", () => {
    const rrfOnly = declaring({ ...POSTGRES_LIKE, nativeFusion: ["rrf"] });
    const weighted = { strategy: "weighted", weights: { lexical: 1, dense: 1 } };
    expect(
      refusalsOf({ retrieval: { mode: "hybrid", dense: DENSE, fusion: weighted } }, rrfOnly),
    ).toStrictEqual([
      {
        code: "rag.unsupported-capability",
        message: `docs-rag: weighted fusion (neither nativeFusion nor retrieveArms) — DocsRag does not serve it`,
      },
    ]);
    expect(codesOf({ retrieval: { mode: "hybrid", dense: DENSE } }, rrfOnly)).toStrictEqual([]);
    // the default capabilities fuse nothing natively: a custom hybrid source runs its arms
    expect(codesOf({ retrieval: { mode: "hybrid", dense: DENSE } })).toStrictEqual([
      "rag.unsupported-capability",
    ]);
    expect(codesOf({ retrieval: { mode: "hybrid", dense: DENSE } }, WithArms)).toStrictEqual([]);
    expect(
      codesOf(
        { retrieval: { mode: "hybrid", dense: DENSE, fusion: weighted } },
        CompositeHybridRagSource,
      ),
    ).toStrictEqual([]);
    expect(
      codesOf(
        { retrieval: { mode: "hybrid", dense: { ...DENSE, similarity: "l2" } } },
        InMemoryVectorRagSource,
      ),
    ).toStrictEqual([]);
  });

  it("a source without lexical retrieval refuses a lexical @Rag; one with dense: true serves any vector", () => {
    const vectorsOnly = declaring({ lexical: [], dense: true, metadataFilter: false });
    expect(codesOf({}, vectorsOnly)).toStrictEqual(["rag.unsupported-capability"]);
    expect(
      codesOf({ retrieval: { mode: "dense", dense: { ...DENSE, similarity: "l2" } } }, vectorsOnly),
    ).toStrictEqual([]);
  });

  it("malformed capabilities fail closed", () => {
    for (const [capabilities, problem] of [
      [null, "no RagCapabilities object"],
      [
        { lexical: "bm25", dense: true, metadataFilter: true },
        "lexical is no list of lexical kinds",
      ],
      [
        { lexical: ["fuzzy"], dense: true, metadataFilter: true },
        "lexical is no list of lexical kinds",
      ],
      [
        { lexical: [], dense: "yes", metadataFilter: true },
        "dense is not true, false or an object",
      ],
      [
        { lexical: [], dense: true, nativeFusion: ["sum"], metadataFilter: true },
        "nativeFusion is no list of fusion strategies",
      ],
      [
        { lexical: [], dense: true, nativeFusion: "rrf", metadataFilter: true },
        "nativeFusion is no list of fusion strategies",
      ],
      [{ lexical: [], dense: true }, "metadataFilter is no boolean"],
    ] as const) {
      const cls = declaring(capabilities);
      expect(refusalsOf({}, cls)).toStrictEqual([
        {
          code: "rag.unsupported-capability",
          message: `docs-rag: DocsRag.capabilities is malformed — ${problem}`,
        },
      ]);
    }
  });
});

describe("#1551 AC1: [rag.invalid-retrieval] and [rag.invalid-dimensions]", () => {
  it("a malformed policy is refused before any capability is read", () => {
    const sqlite = SqliteFtsRagSource;
    expect(refusalsOf({ retrieval: "hybrid" }, sqlite)).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: `docs-rag: retrieval is a string, not { mode: "lexical" | "dense" | "hybrid", … }`,
      },
    ]);
    expect(codesOf({ retrieval: { mode: "semantic" } })).toStrictEqual(["rag.invalid-retrieval"]);
    expect(codesOf({ retrieval: null })).toStrictEqual(["rag.invalid-retrieval"]);
    expect(codesOf({ retrieval: [] })).toStrictEqual(["rag.invalid-retrieval"]);
  });

  it("each arm's fields, and keys the mode does not have", () => {
    expect(refusalsOf({ retrieval: { mode: "dense" } })).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.dense is undefined, not { embeddingModel, dimensions }",
      },
    ]);
    expect(
      refusalsOf({
        retrieval: {
          mode: "dense",
          dense: { embeddingModel: " ", dimensions: 0, similarity: "jaccard" },
        },
      }),
    ).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.dense.embeddingModel is a string, not a model name",
      },
      {
        code: "rag.invalid-dimensions",
        message: "docs-rag: retrieval.dense.dimensions is 0, not a whole number from 1",
      },
      {
        code: "rag.invalid-retrieval",
        message: `docs-rag: retrieval.dense.similarity is a string, not "cosine", "dot" or "l2"`,
      },
    ]);
    expect(codesOf({ retrieval: { mode: "dense", dense: { embeddingModel: "m" } } })).toStrictEqual(
      ["rag.invalid-dimensions"],
    );
    expect(
      refusalsOf({ retrieval: { mode: "lexical", lexical: { kind: "fuzzy", language: "" } } }),
    ).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: `docs-rag: retrieval.lexical.kind is a string, not "bm25" or "full-text"`,
      },
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.lexical.language is a string, not a language name",
      },
    ]);
    expect(codesOf({ retrieval: { mode: "lexical", lexical: "yes" } })).toStrictEqual([
      "rag.invalid-retrieval",
    ]);
    expect(codesOf({ retrieval: { mode: "lexical", lexical: true } })).toStrictEqual([]);
    expect(
      codesOf({ retrieval: { mode: "lexical", lexical: { language: "english" } } }),
    ).toStrictEqual([]);
    expect(
      refusalsOf({ retrieval: { mode: "dense", dense: DENSE, fusion: { strategy: "rrf" } } }),
    ).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.fusion has no meaning in a dense retrieval",
      },
    ]);
    expect(codesOf({ retrieval: { mode: "lexical", dense: DENSE } })).toStrictEqual([
      "rag.invalid-retrieval",
    ]);
  });

  it("the #1519 shorthand beside retrieval names the same dense arm, or is refused", () => {
    const hybrid = { mode: "hybrid", dense: DENSE };
    expect(codesOf({ retrieval: hybrid, ...DENSE }, WithArms)).toStrictEqual([]);
    expect(refusalsOf({ retrieval: hybrid, embeddingModel: "other" }, WithArms)).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message:
          "docs-rag: embeddingModel differs from retrieval.dense.embeddingModel — name the model once",
      },
    ]);
    expect(refusalsOf({ retrieval: hybrid, dimensions: 8 }, WithArms)).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message:
          "docs-rag: dimensions 8 differ from retrieval.dense.dimensions 1536 — name them once",
      },
    ]);
    expect(refusalsOf({ retrieval: { mode: "lexical" }, embeddingModel: "m" })).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message:
          "docs-rag: embeddingModel / dimensions name a dense arm a lexical retrieval does not have",
      },
    ]);
    expect(codesOf({ retrieval: { mode: "dense", dense: "x" }, dimensions: 8 })).toContain(
      "rag.invalid-retrieval",
    );
  });
});

describe("#1551 AC1: [rag.invalid-fusion]", () => {
  const hybrid = (fusion: unknown, candidatesPerArm?: unknown) => ({
    retrieval: {
      mode: "hybrid",
      dense: DENSE,
      ...(fusion === undefined ? {} : { fusion }),
      ...(candidatesPerArm === undefined ? {} : { candidatesPerArm }),
    },
  });
  const messageOf = (fusion: unknown, candidatesPerArm?: unknown, reranker?: Class) =>
    refusalsOf(
      { ...hybrid(fusion, candidatesPerArm), ...(reranker === undefined ? {} : { reranker }) },
      WithArms,
    ).map((one) => `${one.code}: ${one.message}`);

  it("rrf k, the weights and their sum", () => {
    expect(messageOf({ strategy: "rrf", k: 0 })).toStrictEqual([
      "rag.invalid-fusion: docs-rag: rrf k is 0, not a whole number from 1",
    ]);
    expect(messageOf({ strategy: "rrf", k: 1.5 })).toHaveLength(1);
    expect(messageOf({ strategy: "rrf", k: 1 })).toStrictEqual([]);
    expect(messageOf({ strategy: "rrf", weights: { lexical: -1 } })).toStrictEqual([
      "rag.invalid-fusion: docs-rag: the lexical weight is -1, not a finite number from 0",
    ]);
    expect(
      messageOf({ strategy: "rrf", weights: { dense: Number.POSITIVE_INFINITY } }),
    ).toStrictEqual([
      "rag.invalid-fusion: docs-rag: the dense weight is Infinity, not a finite number from 0",
    ]);
    expect(messageOf({ strategy: "weighted", weights: { lexical: 0, dense: 0 } })).toStrictEqual([
      "rag.invalid-fusion: docs-rag: the weights add up to 0: one arm must count",
    ]);
    expect(messageOf({ strategy: "weighted", weights: { lexical: 0, dense: 1 } })).toStrictEqual(
      [],
    );
    expect(messageOf({ strategy: "weighted" })).toStrictEqual([
      "rag.invalid-fusion: docs-rag: weighted fusion needs weights: { lexical, dense }",
    ]);
    expect(
      messageOf({ strategy: "weighted", weights: { lexical: 1, dense: 1 }, normalization: "z" }),
    ).toStrictEqual([`rag.invalid-fusion: docs-rag: normalization is z, not "min-max" or "rank"`]);
    expect(messageOf({ strategy: "rrf", weights: 3 })).toStrictEqual([
      "rag.invalid-fusion: docs-rag: retrieval.fusion.weights is 3, not { lexical, dense }",
    ]);
    expect(messageOf({ strategy: "sum" })).toStrictEqual([
      `rag.invalid-fusion: docs-rag: retrieval.fusion is an object, not { strategy: "rrf" | "weighted", … }`,
    ]);
    expect(messageOf("rrf")).toHaveLength(1);
  });

  it("candidatesPerArm is at least the candidates fetched: the reranker's, else topK", () => {
    expect(messageOf(undefined, 4)).toStrictEqual([
      "rag.invalid-fusion: docs-rag: candidatesPerArm is 4: a whole number of at least the 5 candidates it fetches",
    ]);
    expect(messageOf(undefined, 5)).toStrictEqual([]);
    expect(messageOf(undefined, 5.5)).toHaveLength(1);
    expect(messageOf(undefined, 29, DocsReranker)).toStrictEqual([
      "rag.invalid-fusion: docs-rag: candidatesPerArm is 29: a whole number of at least the 30 candidates it fetches",
    ]);
    expect(messageOf(undefined, 30, DocsReranker)).toStrictEqual([]);
  });

  it("checkRags runs the retrieval rules after the others", () => {
    expect(() => {
      checkRags([ragOf({ retrieval: { mode: "hybrid", dense: DENSE } }, SqliteFtsRagSource)]);
    }).toThrow(/rag\.unsupported-capability/);
    expect(() => {
      checkRags([ragOf({}, SqliteFtsRagSource)]);
    }).not.toThrow();
  });
});
