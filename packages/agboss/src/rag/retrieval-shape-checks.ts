import { violation, type RuleViolation } from "../graph/rule-error.js";
import { shownLimit } from "../graph/count-limit.js";
import { fusionProblemOf } from "./fusion.js";
import { resolvedFusionOf, type RagFusionPolicy } from "./retrieval-policy.js";

/**
 * The shape of a `@Rag`'s declared retrieval at assembly (#1551), as a JS caller may have written it: its mode and
 * the keys the mode has (`[rag.invalid-retrieval]`), each arm's fields (a vector length `[rag.invalid-dimensions]`),
 * its fusion and `candidatesPerArm` (`[rag.invalid-fusion]`), and the #1519 shorthand beside it.
 */

const MODES = ["lexical", "dense", "hybrid"];
export const LEXICAL_KINDS = ["bm25", "full-text"];
const SIMILARITIES = ["cosine", "dot", "l2"];
export const STRATEGIES = ["rrf", "weighted"];
/** The keys each mode may carry. */
const KEYS_OF: Readonly<Record<string, readonly string[]>> = {
  lexical: ["mode", "lexical"],
  dense: ["mode", "dense"],
  hybrid: ["mode", "lexical", "dense", "fusion", "candidatesPerArm"],
};

export type Found = RuleViolation[];

export const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isName = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

export const isCount = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1;

/** The lexical arm as declared: `true` or `{ kind?, language? }`. */
function lexicalViolations(name: string, lexical: unknown): Found {
  if (lexical === undefined || lexical === true) return [];
  if (!isObject(lexical))
    return [
      invalid(
        name,
        `retrieval.lexical is ${shownLimit(lexical)}, not true or { kind?, language? }`,
      ),
    ];
  const found: Found = [];
  const { kind, language } = lexical;
  if (kind !== undefined && !LEXICAL_KINDS.includes(kind as string))
    found.push(
      invalid(name, `retrieval.lexical.kind is ${shownLimit(kind)}, not "bm25" or "full-text"`),
    );
  if (language !== undefined && !isName(language))
    found.push(
      invalid(name, `retrieval.lexical.language is ${shownLimit(language)}, not a language name`),
    );
  return found;
}

/** The dense arm as declared: `{ embeddingModel, dimensions, similarity? }`. */
function denseViolations(name: string, dense: unknown): Found {
  if (!isObject(dense))
    return [
      invalid(name, `retrieval.dense is ${shownLimit(dense)}, not { embeddingModel, dimensions }`),
    ];
  const found: Found = [];
  const { embeddingModel, dimensions, similarity } = dense;
  if (!isName(embeddingModel))
    found.push(
      invalid(
        name,
        `retrieval.dense.embeddingModel is ${shownLimit(embeddingModel)}, not a model name`,
      ),
    );
  if (!isCount(dimensions))
    found.push(
      violation(
        "rag.invalid-dimensions",
        `${name}: retrieval.dense.dimensions is ${shownLimit(dimensions)}, not a whole number from 1`,
        [name],
      ),
    );
  if (similarity !== undefined && !SIMILARITIES.includes(similarity as string))
    found.push(
      invalid(
        name,
        `retrieval.dense.similarity is ${shownLimit(similarity)}, not "cosine", "dot" or "l2"`,
      ),
    );
  return found;
}

const invalid = (name: string, message: string): RuleViolation =>
  violation("rag.invalid-retrieval", `${name}: ${message}`, [name]);

const invalidFusion = (name: string, message: string): RuleViolation =>
  violation("rag.invalid-fusion", `${name}: ${message}`, [name]);

/** What is wrong with a declared fusion's shape; `undefined` when it is `{ strategy, … }` of the right parts. */
function fusionShapeProblem(fusion: unknown): string | undefined {
  if (!isObject(fusion) || !STRATEGIES.includes(fusion.strategy as string))
    return `retrieval.fusion is ${shownLimit(fusion)}, not { strategy: "rrf" | "weighted", … }`;
  if (fusion.strategy === "weighted" && !isObject(fusion.weights))
    return "weighted fusion needs weights: { lexical, dense }";
  if (fusion.weights !== undefined && !isObject(fusion.weights))
    return `retrieval.fusion.weights is ${shownLimit(fusion.weights)}, not { lexical, dense }`;
  return fusionProblemOf(resolvedFusionOf(fusion as RagFusionPolicy));
}

/** The fusion of a hybrid retrieval and its `candidatesPerArm`. */
function fusionViolations(
  name: string,
  fusion: unknown,
  candidatesPerArm: unknown,
  candidates: number,
): Found {
  const problem = fusion === undefined ? undefined : fusionShapeProblem(fusion);
  const found: Found = problem === undefined ? [] : [invalidFusion(name, problem)];
  if (
    candidatesPerArm !== undefined &&
    (!isCount(candidatesPerArm) || candidatesPerArm < candidates)
  )
    found.push(
      invalidFusion(
        name,
        `candidatesPerArm is ${shownLimit(candidatesPerArm)}: a whole number of at least the ${String(candidates)} candidates it fetches`,
      ),
    );
  return found;
}

/** What one `@Rag` declares, as a JS caller may have written it. */
export interface Declared {
  readonly name: string;
  readonly retrieval: unknown;
  readonly embeddingModel: unknown;
  readonly dimensions: unknown;
  readonly candidates: number;
}

/** The shorthand `embeddingModel` / `dimensions` beside `retrieval`: the same arm or none. */
function shorthandViolations(
  declared: Declared,
  retrieval: Readonly<Record<string, unknown>>,
): Found {
  const { name, embeddingModel, dimensions } = declared;
  if (embeddingModel === undefined && dimensions === undefined) return [];
  if (retrieval.mode === "lexical")
    return [
      invalid(
        name,
        `embeddingModel / dimensions name a dense arm a lexical retrieval does not have`,
      ),
    ];
  const dense = isObject(retrieval.dense) ? retrieval.dense : {};
  const found: Found = [];
  if (embeddingModel !== undefined && embeddingModel !== dense.embeddingModel)
    found.push(
      invalid(
        name,
        `embeddingModel differs from retrieval.dense.embeddingModel — name the model once`,
      ),
    );
  if (dimensions !== undefined && dimensions !== dense.dimensions)
    found.push(
      invalid(
        name,
        `dimensions ${shownLimit(dimensions)} differ from retrieval.dense.dimensions ${shownLimit(dense.dimensions)} — name them once`,
      ),
    );
  return found;
}

/** Every violation of one `@Rag`'s declared retrieval, before any capability is read. */
export function shapeViolations(declared: Declared): Found {
  const { name, retrieval, candidates } = declared;
  if (retrieval === undefined) return [];
  if (!isObject(retrieval) || !MODES.includes(retrieval.mode as string))
    return [
      invalid(
        name,
        `retrieval is ${shownLimit(retrieval)}, not { mode: "lexical" | "dense" | "hybrid", … }`,
      ),
    ];
  const mode = retrieval.mode as string;
  const allowed = KEYS_OF[mode] ?? [];
  const found: Found = Object.keys(retrieval)
    .filter((key) => !allowed.includes(key))
    .map((key) => invalid(name, `retrieval.${key} has no meaning in a ${mode} retrieval`));
  if (mode !== "dense") found.push(...lexicalViolations(name, retrieval.lexical));
  if (mode !== "lexical") found.push(...denseViolations(name, retrieval.dense));
  if (mode === "hybrid")
    found.push(...fusionViolations(name, retrieval.fusion, retrieval.candidatesPerArm, candidates));
  found.push(...shorthandViolations(declared, retrieval));
  return found;
}
