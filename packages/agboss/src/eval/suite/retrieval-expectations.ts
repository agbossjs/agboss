import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { evaluateRetrieval, type RetrievalExpectation } from "../../rag/retrieval-evaluation.js";

/**
 * What a case expects of what the knowledge bases found during the run (#887), checked before the
 * judges, deterministic, no model, $0: it is no `@Judge` call and no part of a judge's calibration.
 * The contract is the one of a test, `RetrievalExpectation`, judged by the same `evaluateRetrieval`;
 * the passages are the ones every agent of the run's tree was given, each search of every turn of
 * the case, read by their `id` and `source`. `k` cuts each search to its own top K.
 */

const sizeOf = (list: readonly string[] | undefined): number => list?.length ?? 0;

/** Whether the expectations say anything. */
export const hasRetrievalExpectations = (expected: RetrievalExpectation | undefined): boolean =>
  expected !== undefined &&
  sizeOf(expected.requiredDocIds) +
    sizeOf(expected.requiredSources) +
    sizeOf(expected.forbiddenDocIds) +
    (expected.minRecallAtK === undefined ? 0 : 1) +
    (expected.k === undefined ? 0 : 1) >
    0;

/** The expectations as plain data: every list present and sorted. */
export interface EvalRetrievalData {
  readonly requiredDocIds: readonly string[];
  readonly requiredSources: readonly string[];
  readonly forbiddenDocIds: readonly string[];
  readonly minRecallAtK?: number;
  readonly k?: number;
}

const optionalOf = <K extends string>(
  key: K,
  value: number | undefined,
): Partial<Record<K, number>> => (value === undefined ? {} : ({ [key]: value } as never));

/** The expectations as plain data, the lists sorted: what a case's hash and its report keep. */
export const retrievalDataOf = (expected: RetrievalExpectation | undefined): EvalRetrievalData => ({
  requiredDocIds: [...(expected?.requiredDocIds ?? [])].sort(),
  requiredSources: [...(expected?.requiredSources ?? [])].sort(),
  forbiddenDocIds: [...(expected?.forbiddenDocIds ?? [])].sort(),
  ...optionalOf("minRecallAtK", expected?.minRecallAtK),
  ...optionalOf("k", expected?.k),
});

const isText = (entry: unknown): boolean => typeof entry === "string" && entry !== "";

/** The share `minRecallAtK` names: a number in (0, 1]. */
const isShare = (value: unknown): boolean => typeof value === "number" && value > 0 && value <= 1;

/** Why `k` or `minRecallAtK` is no sound one; none = both are. */
function numbersProblemOf(expected: RetrievalExpectation): string | undefined {
  const { k, minRecallAtK: recall } = expected;
  if (k !== undefined && !(Number.isInteger(k) && k >= 1)) return "k is a positive integer";
  if (recall !== undefined && !isShare(recall)) return "minRecallAtK is a number in (0, 1]";
  return recall !== undefined && sizeOf(expected.requiredDocIds) === 0
    ? "minRecallAtK is the share of requiredDocIds found: list them"
    : undefined;
}

/** Why an expectation is no sound one (`[eval.bad-retrieval]`); none = it is. */
export function retrievalProblemOf(expected: RetrievalExpectation): string | undefined {
  const lists = [
    ["requiredDocIds", expected.requiredDocIds],
    ["requiredSources", expected.requiredSources],
    ["forbiddenDocIds", expected.forbiddenDocIds],
  ] as const;
  const bad = lists.find(([, list]) => list?.every(isText) === false);
  if (bad !== undefined) return `${bad[0]} lists texts, none empty`;
  const numeric = numbersProblemOf(expected);
  if (numeric !== undefined) return numeric;
  const forbidden = new Set(expected.forbiddenDocIds);
  const both = expected.requiredDocIds?.find((id) => forbidden.has(id));
  return both === undefined ? undefined : `${both} is both required and forbidden`;
}

/** Each search's own top K (all its results without `k`), the searches of the run together. */
const foundOf = (
  retrievals: readonly RagCallRecord[],
  k: number | undefined,
): RagCallRecord["results"] =>
  retrievals.flatMap((call) => (k === undefined ? call.results : call.results.slice(0, k)));

/** Why the run's retrievals fail the expectations, one reason per broken one; none = they pass. */
export function retrievalFailures(
  expected: RetrievalExpectation | undefined,
  retrievals: readonly RagCallRecord[],
): readonly string[] {
  if (expected === undefined) return [];
  // the cut is made per search here: the evaluation judges all the results together
  const found = evaluateRetrieval(foundOf(retrievals, expected.k), { ...expected, k: undefined });
  const { minRecallAtK: minimum } = expected;
  const required = new Set(expected.requiredDocIds).size;
  return [
    // a share short of all is no failure when `minRecallAtK` names it: only the share counts
    ...(minimum === undefined
      ? found.missingDocIds.map((id) => `${id} not retrieved (required)`)
      : []),
    ...found.missingSources.map((source) => `no passage of ${source} retrieved (required)`),
    ...found.forbiddenFound.map((id) => `${id} retrieved (forbidden)`),
    ...(minimum !== undefined && found.recall !== undefined && found.recall < minimum
      ? [
          `recall ${String(required - found.missingDocIds.length)}/${String(required)} of the required passages, under ${String(minimum)}; not retrieved: ${found.missingDocIds.join(", ")}`,
        ]
      : []),
  ];
}
