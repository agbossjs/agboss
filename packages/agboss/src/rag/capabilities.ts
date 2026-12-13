import type {
  RagFusionStrategy,
  RagLexicalKind,
  RagSimilarity,
  ResolvedRagDense,
  ResolvedRagLexical,
} from "./retrieval-policy.js";

/**
 * What a knowledge base's backend can serve (#1551), declared once on its class — `static readonly capabilities:
 * RagCapabilities` — and checked against every `@Rag({ retrieval })` bound to it at assembly
 * (`[rag.unsupported-capability]`): a hybrid or dense `@Rag` is never silently run lexical-only.
 */
export interface RagCapabilities {
  /** The lexical rankings it serves; empty: no lexical retrieval. */
  readonly lexical: readonly RagLexicalKind[];
  /** Dense retrieval: none, any, or within a vector length and some similarities. */
  readonly dense:
    | false
    | true
    | {
        readonly maxDimensions?: number;
        readonly similarities?: readonly RagSimilarity[];
      };
  /** The fusions it runs itself, in one query (`retrieve` reads `options.retrieval.fusion`). */
  readonly nativeFusion?: readonly RagFusionStrategy[];
  /** Whether `search(query, { filter })` reaches it: a source without it refuses a filter. */
  readonly metadataFilter: boolean;
}

/**
 * The capabilities of a source that declares none: a custom `RagSource` that implements `retrieve` itself is
 * trusted with any lexical or dense retrieval and a filter (it reads `options.retrieval` and `options.queryVector`).
 */
export const DEFAULT_RAG_CAPABILITIES: RagCapabilities = Object.freeze({
  lexical: Object.freeze(["bm25", "full-text"] as const),
  dense: true,
  metadataFilter: true,
});

/** The capabilities a source's class declares (its own or an inherited `static capabilities`), else the default. */
export function capabilitiesOf(cls: object): RagCapabilities {
  const declared: unknown = Reflect.get(cls, "capabilities");
  return declared === undefined ? DEFAULT_RAG_CAPABILITIES : (declared as RagCapabilities);
}

/** Whether a source's class can run two arms for the core to fuse: it has `retrieveArms`. */
export function hasRetrieveArms(cls: object): boolean {
  const prototype: unknown = Reflect.get(cls, "prototype");
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    typeof Reflect.get(prototype, "retrieveArms") === "function"
  );
}

/** Whether a source fuses `strategy` itself, in one query. */
export const fusesNatively = (
  capabilities: RagCapabilities,
  strategy: RagFusionStrategy,
): boolean => capabilities.nativeFusion?.includes(strategy) === true;

/** What of a lexical arm a source of `capabilities` cannot serve; none when it can (#1551). */
export function lexicalProblem(
  lexical: ResolvedRagLexical,
  capabilities: RagCapabilities,
): string | undefined {
  const { kind } = lexical;
  if (kind !== undefined && !capabilities.lexical.includes(kind))
    return `it does not rank by ${kind}`;
  return capabilities.lexical.length === 0 ? "it retrieves no words" : undefined;
}

/** What of a dense arm's vector length a ceiling refuses; none under it. */
function lengthProblem(dimensions: number | undefined, maxDimensions: number): string | undefined {
  if (dimensions === undefined)
    return `it holds vectors of at most ${String(maxDimensions)} dimensions: declare dimensions`;
  return dimensions > maxDimensions
    ? `it holds vectors of at most ${String(maxDimensions)} dimensions, not ${String(dimensions)}`
    : undefined;
}

/** What of a dense arm a source of `capabilities` cannot serve; none when it can (#1551). */
export function denseProblem(
  dense: ResolvedRagDense,
  capabilities: RagCapabilities,
): string | undefined {
  const served = capabilities.dense;
  if (typeof served !== "object") return served ? undefined : "it holds no vectors";
  const { maxDimensions, similarities } = served;
  const length =
    maxDimensions === undefined ? undefined : lengthProblem(dense.dimensions, maxDimensions);
  if (length !== undefined) return length;
  return similarities === undefined || similarities.includes(dense.similarity)
    ? undefined
    : `it does not compare by ${dense.similarity}`;
}
