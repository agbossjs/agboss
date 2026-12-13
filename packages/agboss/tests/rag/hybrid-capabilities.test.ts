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
  denseProblem,
  hasRetrieveArms,
  lexicalProblem,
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

/** Every violation a `@Rag`'s retrieval is refused with, its nodes too. */
function violationsOf(options: Record<string, unknown>, base?: Class): unknown[] {
  try {
    checkRetrievals([ragOf(options, base)]);
    return [];
  } catch (error) {
    return (error as { violations?: unknown[] }).violations ?? [];
  }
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
        message: "docs-rag: DocsRag cannot serve its dense arm: it holds no vectors",
      },
      {
        code: "rag.unsupported-capability",
        message:
          "docs-rag: DocsRag cannot serve its rrf fusion: neither nativeFusion nor retrieveArms",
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
        message: "docs-rag: DocsRag cannot serve its lexical arm: it does not rank by bm25",
      },
    ]);
    expect(refusalsOf(hybrid({ dimensions: 4001 }), postgres)[0]?.message).toBe(
      "docs-rag: DocsRag cannot serve its dense arm: it holds vectors of at most 4000 dimensions, not 4001",
    );
    expect(codesOf(hybrid({ dimensions: 4000 }), postgres)).toStrictEqual([]);
    expect(refusalsOf(hybrid({ similarity: "dot" }), postgres)).toStrictEqual([
      {
        code: "rag.unsupported-capability",
        message: "docs-rag: DocsRag cannot serve its dense arm: it does not compare by dot",
      },
    ]);
    // a backend with a vector ceiling needs the length declared
    expect(refusalsOf({ embeddingModel: "m" }, postgres)[0]?.message).toBe(
      "docs-rag: DocsRag cannot serve its dense arm: it holds vectors of at most 4000 dimensions: declare dimensions",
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
        message:
          "docs-rag: DocsRag cannot serve its weighted fusion: neither nativeFusion nor retrieveArms",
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

describe("#1551: what an arm a source cannot serve says", () => {
  const caps = (
    dense: RagCapabilities["dense"],
    lexical: RagCapabilities["lexical"] = ["full-text"],
  ) => ({ lexical, dense, metadataFilter: false }) satisfies RagCapabilities;
  const arm = (dimensions?: number, similarity: "cosine" | "dot" | "l2" = "cosine") => ({
    embeddingModel: "m",
    ...(dimensions === undefined ? {} : { dimensions }),
    similarity,
  });

  it("a lexical arm: no words at all, or another ranking", () => {
    expect(lexicalProblem({ language: "simple" }, caps(true, []))).toBe("it retrieves no words");
    expect(lexicalProblem({ kind: "bm25", language: "simple" }, caps(true, []))).toBe(
      "it does not rank by bm25",
    );
    expect(lexicalProblem({ kind: "bm25", language: "simple" }, caps(true))).toBe(
      "it does not rank by bm25",
    );
    expect(lexicalProblem({ kind: "full-text", language: "simple" }, caps(true))).toBeUndefined();
    expect(lexicalProblem({ language: "simple" }, caps(true))).toBeUndefined();
  });

  it("a dense arm: no vectors, a length past the ceiling or undeclared under one, another similarity", () => {
    expect(denseProblem(arm(8), caps(false))).toBe("it holds no vectors");
    expect(denseProblem(arm(), caps(true))).toBeUndefined();
    expect(denseProblem(arm(5000), caps({}))).toBeUndefined();
    expect(denseProblem(arm(), caps({}))).toBeUndefined();
    expect(denseProblem(arm(4), caps({ maxDimensions: 4 }))).toBeUndefined();
    expect(denseProblem(arm(5), caps({ maxDimensions: 4 }))).toBe(
      "it holds vectors of at most 4 dimensions, not 5",
    );
    expect(denseProblem(arm(3), caps({ maxDimensions: 4 }))).toBeUndefined();
    expect(denseProblem(arm(), caps({ maxDimensions: 4 }))).toBe(
      "it holds vectors of at most 4 dimensions: declare dimensions",
    );
    expect(denseProblem(arm(3, "l2"), caps({ similarities: ["cosine", "dot"] }))).toBe(
      "it does not compare by l2",
    );
    expect(denseProblem(arm(3, "dot"), caps({ similarities: ["cosine", "dot"] }))).toBeUndefined();
    // the length is said first
    expect(denseProblem(arm(9, "l2"), caps({ maxDimensions: 4, similarities: ["cosine"] }))).toBe(
      "it holds vectors of at most 4 dimensions, not 9",
    );
  });
});

describe("#1551: the shape rules, one by one", () => {
  it("malformed capabilities name the @Rag as their node", () => {
    expect(violationsOf({}, declaring(null))).toStrictEqual([
      expect.objectContaining({ code: "rag.unsupported-capability", nodes: ["docs-rag"] }),
    ]);
  });

  it("every violation names the @Rag as its node", () => {
    for (const options of [
      { retrieval: { mode: "semantic" } },
      { retrieval: { mode: "hybrid", dense: DENSE, fusion: { strategy: "rrf", k: 0 } } },
      { retrieval: { mode: "dense", dense: { embeddingModel: "m", dimensions: 0 } } },
      { retrieval: { mode: "hybrid", dense: DENSE } },
    ])
      expect(violationsOf(options)).toStrictEqual([
        expect.objectContaining({ nodes: ["docs-rag"] }),
      ]);
  });

  it("each similarity is a similarity: cosine, dot and l2", () => {
    for (const similarity of ["cosine", "dot", "l2"])
      expect(
        codesOf({
          retrieval: { mode: "dense", dense: { embeddingModel: "m", dimensions: 8, similarity } },
        }),
      ).toStrictEqual([]);
  });

  it("a model name is a non-blank text; a length a whole number from 1", () => {
    expect(
      codesOf({ retrieval: { mode: "dense", dense: { embeddingModel: 42, dimensions: 8 } } }),
    ).toStrictEqual(["rag.invalid-retrieval"]);
    expect(
      codesOf({ retrieval: { mode: "dense", dense: { embeddingModel: "m", dimensions: 1 } } }),
    ).toStrictEqual([]);
    expect(
      codesOf({
        retrieval: {
          mode: "dense",
          dense: { embeddingModel: "m", dimensions: 8, similarity: "l2" },
        },
      }),
    ).toStrictEqual([]);
    expect(
      codesOf({
        retrieval: {
          mode: "dense",
          dense: { embeddingModel: "m", dimensions: 8, similarity: "dot" },
        },
      }),
    ).toStrictEqual([]);
    expect(codesOf({ retrieval: { mode: "lexical", lexical: { language: 7 } } })).toStrictEqual([
      "rag.invalid-retrieval",
    ]);
  });

  it("an arm's fields are read only in a mode that has the arm: a stray key is one violation", () => {
    expect(refusalsOf({ retrieval: { mode: "dense", dense: DENSE, lexical: "x" } })).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.lexical has no meaning in a dense retrieval",
      },
    ]);
    expect(
      refusalsOf({ retrieval: { mode: "dense", dense: DENSE, fusion: { strategy: "sum" } } }),
    ).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.fusion has no meaning in a dense retrieval",
      },
    ]);
    expect(
      refusalsOf({ retrieval: { mode: "lexical", candidatesPerArm: 1 } }).map((one) => one.code),
    ).toStrictEqual(["rag.invalid-retrieval"]);
    expect(refusalsOf({ retrieval: { mode: "lexical", lexical: "yes" } })).toStrictEqual([
      {
        code: "rag.invalid-retrieval",
        message: "docs-rag: retrieval.lexical is a string, not true or { kind?, language? }",
      },
    ]);
  });

  it("a hybrid policy may name every key of its mode", () => {
    expect(
      codesOf(
        {
          retrieval: {
            mode: "hybrid",
            lexical: { kind: "bm25", language: "english" },
            dense: { ...DENSE, similarity: "dot" },
            fusion: { strategy: "rrf", k: 1, weights: { lexical: 1, dense: 0 } },
            candidatesPerArm: 5,
          },
        },
        WithArms,
      ),
    ).toStrictEqual([]);
  });

  it("a fetched count of 1 is enough for candidatesPerArm 1", () => {
    expect(
      codesOf(
        { topK: 1, retrieval: { mode: "hybrid", dense: DENSE, candidatesPerArm: 1 } },
        WithArms,
      ),
    ).toStrictEqual([]);
  });
});
