/**
 * How a knowledge base retrieves (#1551): `@Rag({ retrieval })` — by words (`lexical`), by meaning (`dense`, the
 * query's vector from the `@Rag`'s embedding model) or both at once (`hybrid`, two ranked lists fused into one).
 * Provider-neutral: a backend reads the resolved policy in `RagRetrieveOptions.retrieval`, and declares what it can
 * serve in its `static capabilities` (`RagCapabilities`), checked at assembly.
 */

/** How a lexical arm ranks: BM25, or a database's full-text ranking (`ts_rank`, …). */
export type RagLexicalKind = "bm25" | "full-text";

/** How a dense arm compares vectors. */
export type RagSimilarity = "cosine" | "dot" | "l2";

/** How a hybrid retrieval fuses its two ranked lists. */
export type RagFusionStrategy = "rrf" | "weighted";

/** What a retrieval reads: words, meaning, or both. */
export type RagRetrievalMode = "lexical" | "dense" | "hybrid";

/** How weighted fusion puts each arm's scores on one scale. */
export type RagFusionNormalization = "min-max" | "rank";

/** The lexical arm: `true`, or its ranking (`kind`; default the backend's own) and text language (default `"simple"`). */
export type RagLexicalMode = true | { readonly kind?: RagLexicalKind; readonly language?: string };

/** The dense arm: the embedding model of the vectors, their length and how they are compared (default `"cosine"`). */
export interface RagDenseMode {
  readonly embeddingModel: string;
  readonly dimensions: number;
  readonly similarity?: RagSimilarity;
}

/** How much each arm counts in a fusion. */
export interface RagFusionWeights {
  readonly lexical: number;
  readonly dense: number;
}

/**
 * How a hybrid retrieval fuses: reciprocal rank fusion (`rrf`, the default: `k = 60`, weights 1 and 1 — ranks only,
 * portable across backends), or a weighted sum of each arm's scores normalized to `[0, 1]` (`min-max`, the
 * default, or `rank`).
 */
export type RagFusionPolicy =
  | {
      readonly strategy: "rrf";
      readonly k?: number;
      readonly weights?: { readonly lexical?: number; readonly dense?: number };
    }
  | {
      readonly strategy: "weighted";
      readonly weights: RagFusionWeights;
      readonly normalization?: RagFusionNormalization;
    };

/**
 * `@Rag({ retrieval })`: by words (the default), by meaning, or both fused. `candidatesPerArm` is how many results
 * each arm of a hybrid retrieval ranks before the fusion (default `max(4 × candidates, 40)`, where candidates is
 * the reranker's `candidates`, else `topK`).
 */
export type RagRetrievalPolicy =
  | { readonly mode: "lexical"; readonly lexical?: RagLexicalMode }
  | { readonly mode: "dense"; readonly dense: RagDenseMode }
  | {
      readonly mode: "hybrid";
      readonly lexical?: RagLexicalMode;
      readonly dense: RagDenseMode;
      readonly fusion?: RagFusionPolicy;
      readonly candidatesPerArm?: number;
    };

/** A lexical arm with its defaults: the ranking asked (none: the backend's own) and the language. */
export interface ResolvedRagLexical {
  /** The ranking asked; absent: whichever the backend serves. */
  readonly kind?: RagLexicalKind;
  readonly language: string;
}

/**
 * A dense arm with its defaults. `dimensions` is absent only when the `@Rag` named its `embeddingModel` without
 * them (the model's own length); a backend that declares `maxDimensions` is never bound to such a `@Rag`.
 */
export interface ResolvedRagDense {
  readonly embeddingModel: string;
  readonly dimensions?: number;
  readonly similarity: RagSimilarity;
}

/** A fusion with its defaults: every number set. */
export type ResolvedRagFusionPolicy =
  | { readonly strategy: "rrf"; readonly k: number; readonly weights: RagFusionWeights }
  | {
      readonly strategy: "weighted";
      readonly weights: RagFusionWeights;
      readonly normalization: RagFusionNormalization;
    };

/** A retrieval policy with every default set: what `RagRetrieveOptions.retrieval` carries. */
export type ResolvedRagRetrievalPolicy =
  | { readonly mode: "lexical"; readonly lexical: ResolvedRagLexical }
  | { readonly mode: "dense"; readonly dense: ResolvedRagDense }
  | {
      readonly mode: "hybrid";
      readonly lexical: ResolvedRagLexical;
      readonly dense: ResolvedRagDense;
      readonly fusion: ResolvedRagFusionPolicy;
      readonly candidatesPerArm: number;
    };

/** The defaults of the policy. */
export const DEFAULT_RRF_K = 60;
export const DEFAULT_LEXICAL_LANGUAGE = "simple";
const MIN_CANDIDATES_PER_ARM = 40;
const CANDIDATES_PER_ARM_FACTOR = 4;

/** What of a `@Rag` the policy is resolved from. */
export interface RetrievalDeclaration {
  readonly retrieval?: RagRetrievalPolicy | undefined;
  readonly embeddingModel?: string | undefined;
  readonly dimensions?: number | undefined;
  readonly topK: number;
  /** The reranker's `candidates`, when the `@Rag` reranks. */
  readonly candidates?: number | undefined;
}

/** The candidates a retrieval fetches: the reranker's `candidates`, else `topK`. */
export const effectiveCandidateTopK = (declared: RetrievalDeclaration): number =>
  declared.candidates ?? declared.topK;

/** The default `candidatesPerArm` of a hybrid retrieval: `max(4 × candidates, 40)`. */
export const defaultCandidatesPerArm = (declared: RetrievalDeclaration): number =>
  Math.max(effectiveCandidateTopK(declared) * CANDIDATES_PER_ARM_FACTOR, MIN_CANDIDATES_PER_ARM);

const lexicalOf = (mode: RagLexicalMode | undefined): ResolvedRagLexical => {
  const given = typeof mode === "object" ? mode : {};
  return {
    ...(given.kind === undefined ? {} : { kind: given.kind }),
    language: given.language ?? DEFAULT_LEXICAL_LANGUAGE,
  };
};

const denseOf = (mode: RagDenseMode): ResolvedRagDense => ({
  embeddingModel: mode.embeddingModel,
  dimensions: mode.dimensions,
  similarity: mode.similarity ?? "cosine",
});

/** Reciprocal rank fusion with its defaults: `k = 60`, each weight 1 unless given. */
const rrfOf = (
  fusion: Extract<RagFusionPolicy, { strategy: "rrf" }> | undefined,
): ResolvedRagFusionPolicy => {
  const weights = fusion?.weights;
  return {
    strategy: "rrf",
    k: fusion?.k ?? DEFAULT_RRF_K,
    weights: { lexical: weights?.lexical ?? 1, dense: weights?.dense ?? 1 },
  };
};

/** A fusion with its defaults set: `rrf` with `k = 60` and weights 1 and 1, `weighted` with `min-max`. */
export function resolvedFusionOf(fusion: RagFusionPolicy | undefined): ResolvedRagFusionPolicy {
  if (fusion?.strategy !== "weighted") return rrfOf(fusion);
  return {
    strategy: "weighted",
    weights: { lexical: fusion.weights.lexical, dense: fusion.weights.dense },
    normalization: fusion.normalization ?? "min-max",
  };
}

/**
 * The policy a `@Rag` declares, every default set: its `retrieval`; else, when it names an `embeddingModel`, a
 * dense retrieval on it (the shorthand of #1519); else a lexical one. Its shape is checked at assembly
 * (`[rag.invalid-retrieval]`): this reads a checked declaration.
 */
export function resolvedRetrievalOf(declared: RetrievalDeclaration): ResolvedRagRetrievalPolicy {
  const { retrieval, embeddingModel, dimensions } = declared;
  if (retrieval === undefined)
    return embeddingModel === undefined
      ? { mode: "lexical", lexical: lexicalOf(undefined) }
      : {
          mode: "dense",
          dense: {
            embeddingModel,
            ...(dimensions === undefined ? {} : { dimensions }),
            similarity: "cosine",
          },
        };
  if (retrieval.mode === "lexical")
    return { mode: "lexical", lexical: lexicalOf(retrieval.lexical) };
  if (retrieval.mode === "dense") return { mode: "dense", dense: denseOf(retrieval.dense) };
  return {
    mode: "hybrid",
    lexical: lexicalOf(retrieval.lexical),
    dense: denseOf(retrieval.dense),
    fusion: resolvedFusionOf(retrieval.fusion),
    candidatesPerArm: retrieval.candidatesPerArm ?? defaultCandidatesPerArm(declared),
  };
}

/** Whether a `@Rag` declares how it retrieves: a `retrieval`, or an `embeddingModel` (dense). */
export const declaresRetrieval = (declared: RetrievalDeclaration): boolean =>
  declared.retrieval !== undefined || declared.embeddingModel !== undefined;

/** The dense arm of a policy; none for a lexical one. */
export const denseArmOf = (policy: ResolvedRagRetrievalPolicy): ResolvedRagDense | undefined =>
  policy.mode === "lexical" ? undefined : policy.dense;
