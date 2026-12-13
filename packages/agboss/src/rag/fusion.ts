import { copyOfResult, type RagSearchResultDto } from "./dto.js";
import type { ResolvedRagFusionPolicy } from "./retrieval-policy.js";

/**
 * The core's reference fusion of two ranked lists (#1551): what a backend without native fusion gets
 * (`CompositeHybridRagSource`, a source's `retrieveArms`), and what a native one must agree with. Deterministic:
 * the same arms and policy give the same list, in the same order, on every machine.
 *
 * - A passage is keyed by its `id`, else by its `source` and `text` (NUL between); its first place in an arm is
 *   its rank there (from 1), a later duplicate in the same arm is dropped.
 * - `rrf`: `w_lex / (k + rank_lex) + w_dense / (k + rank_dense)`, an arm the passage is absent from adding 0.
 * - `weighted`: each non-empty arm normalized to `[0, 1]` — `min-max` of its scores (all equal → 1; an arm with a
 *   result without a finite score is normalized by rank), or `rank`: `1 − (rank − 1) / count` — then
 *   `(w_lex · n_lex + w_dense · n_dense) / (w_lex + w_dense)`.
 * - Ties: the fused score (higher first), then the best rank in either arm, then the dense rank, then the key in
 *   code-unit order.
 * - Each result keeps everything its arm gave (`id`, `title`, `url`, `metadata`): the lexical arm's copy when both
 *   have it; its `score` is the fused one.
 */

/** The two ranked lists of a hybrid retrieval, best first. */
export interface RagRetrievalArms {
  readonly lexical: readonly RagSearchResultDto[];
  readonly dense: readonly RagSearchResultDto[];
}

/** One passage in the fusion: its key, its copy, its rank in each arm (absent: `undefined`). */
interface Candidate {
  readonly key: string;
  readonly result: RagSearchResultDto;
  lexicalRank?: number;
  denseRank?: number;
  score: number;
}

/** A passage's key: its `id`, else its `source` and `text`. */
export const fusionKeyOf = (result: RagSearchResultDto): string =>
  result.id ?? `${result.source}\u0000${result.text}`;

/** An arm without its later duplicates, each passage with its rank from 1. */
function rankedArm(
  arm: readonly RagSearchResultDto[],
): readonly (readonly [string, RagSearchResultDto, number])[] {
  const seen = new Set<string>();
  const ranked: (readonly [string, RagSearchResultDto, number])[] = [];
  for (const result of arm) {
    const key = fusionKeyOf(result);
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push([key, result, ranked.length + 1]);
  }
  return ranked;
}

/** What is wrong with a weight: `undefined` for a finite number from 0. */
const weightProblemOf = (name: string, weight: unknown): string | undefined =>
  typeof weight === "number" && Number.isFinite(weight) && weight >= 0
    ? undefined
    : `the ${name} weight is ${String(weight)}, not a finite number from 0`;

const NORMALIZATIONS: readonly string[] = ["min-max", "rank"];

/** What is wrong with a fusion policy; `undefined` when it holds. Shared by `fuseRetrievals` and assembly. */
export function fusionProblemOf(policy: ResolvedRagFusionPolicy): string | undefined {
  const { lexical, dense } = policy.weights;
  const weight = weightProblemOf("lexical", lexical) ?? weightProblemOf("dense", dense);
  if (weight !== undefined) return weight;
  if (lexical + dense <= 0) return "the weights add up to 0: one arm must count";
  if (policy.strategy === "rrf")
    return Number.isInteger(policy.k) && policy.k >= 1
      ? undefined
      : `rrf k is ${String(policy.k)}, not a whole number from 1`;
  // a JS caller's other value: the type allows two
  return NORMALIZATIONS.includes(policy.normalization)
    ? undefined
    : `normalization is ${policy.normalization}, not "min-max" or "rank"`;
}

/** Each passage of an arm normalized to `[0, 1]`, by key. */
function normalizedArm(
  ranked: readonly (readonly [string, RagSearchResultDto, number])[],
  normalization: "min-max" | "rank",
): ReadonlyMap<string, number> {
  const count = ranked.length;
  const byRank = (): ReadonlyMap<string, number> =>
    new Map(ranked.map(([key, , rank]) => [key, 1 - (rank - 1) / count]));
  if (normalization === "rank") return byRank();
  const scores = ranked.map(([, result]) => result.score);
  if (!scores.every((score): score is number => Number.isFinite(score))) return byRank();
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  return new Map(
    ranked.map(([key], at) => [key, max === min ? 1 : ((scores[at] ?? min) - min) / (max - min)]),
  );
}

/** The candidates of both arms, each once, with its ranks: the lexical arm's copy first. */
function candidatesOf(
  lexical: readonly (readonly [string, RagSearchResultDto, number])[],
  dense: readonly (readonly [string, RagSearchResultDto, number])[],
): Map<string, Candidate> {
  const candidates = new Map<string, Candidate>();
  for (const [key, result, rank] of lexical)
    candidates.set(key, { key, result, lexicalRank: rank, score: 0 });
  for (const [key, result, rank] of dense) {
    const found = candidates.get(key);
    if (found === undefined) candidates.set(key, { key, result, denseRank: rank, score: 0 });
    else found.denseRank = rank;
  }
  return candidates;
}

/** A candidate's best rank in either arm; `Infinity` in neither. */
const bestRankOf = (one: Candidate): number =>
  Math.min(one.lexicalRank ?? Infinity, one.denseRank ?? Infinity);

/**
 * The order of fused passages: score, best rank in either arm, dense rank. Two distinct passages never tie on all
 * three (one rank of a deduplicated arm is one passage), and the sort is stable over the arms' order: deterministic.
 */
function byFusedOrder(a: Candidate, b: Candidate): number {
  if (a.score !== b.score) return b.score - a.score;
  const best = bestRankOf(a) - bestRankOf(b);
  if (best !== 0) return best;
  return (a.denseRank ?? Infinity) - (b.denseRank ?? Infinity);
}

/** Scores every candidate under the policy. */
function score(
  candidates: Iterable<Candidate>,
  policy: ResolvedRagFusionPolicy,
  lexical: readonly (readonly [string, RagSearchResultDto, number])[],
  dense: readonly (readonly [string, RagSearchResultDto, number])[],
): void {
  const { lexical: wLex, dense: wDense } = policy.weights;
  if (policy.strategy === "rrf") {
    const { k } = policy;
    const part = (weight: number, rank: number | undefined): number =>
      rank === undefined ? 0 : weight / (k + rank);
    for (const one of candidates)
      one.score = part(wLex, one.lexicalRank) + part(wDense, one.denseRank);
    return;
  }
  const nLex = normalizedArm(lexical, policy.normalization);
  const nDense = normalizedArm(dense, policy.normalization);
  for (const one of candidates)
    one.score =
      (wLex * (nLex.get(one.key) ?? 0) + wDense * (nDense.get(one.key) ?? 0)) / (wLex + wDense);
}

/**
 * The two arms of a hybrid retrieval fused into one list of at most `limit` passages, best first, each scored by
 * the fusion: `fuseRetrievals({ lexical, dense }, { strategy: "rrf", k: 60, weights: { lexical: 1, dense: 1 } }, 5)`.
 * An invalid policy or limit is a `TypeError`: a fusion never runs on numbers it cannot account for.
 */
export function fuseRetrievals(
  arms: RagRetrievalArms,
  policy: ResolvedRagFusionPolicy,
  limit: number,
): readonly RagSearchResultDto[] {
  const problem = fusionProblemOf(policy);
  if (problem !== undefined) throw new TypeError(`fuseRetrievals: ${problem}`);
  if (!Number.isInteger(limit) || limit < 0)
    throw new TypeError(`fuseRetrievals: limit is ${String(limit)}, not a whole number from 0`);
  const lexical = rankedArm(arms.lexical);
  const dense = rankedArm(arms.dense);
  const candidates = candidatesOf(lexical, dense);
  score(candidates.values(), policy, lexical, dense);
  return [...candidates.values()]
    .sort(byFusedOrder)
    .slice(0, limit)
    .map((one) => copyOfResult(one.result, { score: one.score }));
}
