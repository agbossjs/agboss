import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";

/**
 * What a case expects of what the knowledge bases found during the run (#887), checked before the
 * judges, deterministic, no model, $0: it is no `@Judge` call and no part of a judge's calibration.
 * The passages are the ones every agent of the run's tree was given — each search of every turn of
 * the case — read by their `id` and `source`.
 */

/** `evalCase({ retrieval })`: the passages the run's searches must and must not have found. */
export interface EvalRetrievalExpectations {
  /** Passages (by `id`) some search must have found. */
  readonly requiredDocIds?: readonly string[];
  /** Documents (by `source`) some search must have found a passage of. */
  readonly requiredSources?: readonly string[];
  /** Passages (by `id`) no search may have found. */
  readonly forbiddenDocIds?: readonly string[];
  /**
   * The share of `requiredDocIds` the searches must have found together, in (0, 1]: each search's
   * own results are its top K. Needs `requiredDocIds`.
   */
  readonly minRecallAtK?: number;
}

const sizeOf = (list: readonly string[] | undefined): number => list?.length ?? 0;

/** Whether the expectations say anything. */
export const hasRetrievalExpectations = (
  expected: EvalRetrievalExpectations | undefined,
): boolean =>
  expected !== undefined &&
  sizeOf(expected.requiredDocIds) +
    sizeOf(expected.requiredSources) +
    sizeOf(expected.forbiddenDocIds) +
    (expected.minRecallAtK === undefined ? 0 : 1) >
    0;

/** The expectations as plain data: every list present and sorted. */
export interface EvalRetrievalData {
  readonly requiredDocIds: readonly string[];
  readonly requiredSources: readonly string[];
  readonly forbiddenDocIds: readonly string[];
  readonly minRecallAtK?: number;
}

/** The expectations as plain data, the lists sorted: what a case's hash and its report keep. */
export const retrievalDataOf = (
  expected: EvalRetrievalExpectations | undefined,
): EvalRetrievalData => ({
  requiredDocIds: [...(expected?.requiredDocIds ?? [])].sort(),
  requiredSources: [...(expected?.requiredSources ?? [])].sort(),
  forbiddenDocIds: [...(expected?.forbiddenDocIds ?? [])].sort(),
  ...(expected?.minRecallAtK === undefined ? {} : { minRecallAtK: expected.minRecallAtK }),
});

const isText = (entry: unknown): boolean => typeof entry === "string" && entry !== "";

/** The share `minRecallAtK` names: a number in (0, 1]. */
const isShare = (value: unknown): boolean => typeof value === "number" && value > 0 && value <= 1;

/** Why an expectation is no sound one (`[eval.bad-retrieval]`); none = it is. */
export function retrievalProblemOf(expected: EvalRetrievalExpectations): string | undefined {
  const lists = [
    ["requiredDocIds", expected.requiredDocIds],
    ["requiredSources", expected.requiredSources],
    ["forbiddenDocIds", expected.forbiddenDocIds],
  ] as const;
  const bad = lists.find(([, list]) => list?.every(isText) === false);
  if (bad !== undefined) return `${bad[0]} lists texts, none empty`;
  const { minRecallAtK: recall } = expected;
  if (recall !== undefined && !isShare(recall)) return "minRecallAtK is a number in (0, 1]";
  if (recall !== undefined && sizeOf(expected.requiredDocIds) === 0)
    return "minRecallAtK is the share of requiredDocIds found: list them";
  const forbidden = new Set(expected.forbiddenDocIds);
  const both = expected.requiredDocIds?.find((id) => forbidden.has(id));
  return both === undefined ? undefined : `${both} is both required and forbidden`;
}

const idsOf = (retrievals: readonly RagCallRecord[]): ReadonlySet<string> =>
  new Set(
    retrievals.flatMap((call) =>
      call.results.flatMap((hit) => (hit.id === undefined ? [] : [hit.id])),
    ),
  );

const sourcesOf = (retrievals: readonly RagCallRecord[]): ReadonlySet<string> =>
  new Set(retrievals.flatMap((call) => call.results.map((hit) => hit.source)));

/** Why the run's retrievals fail the expectations, one reason per broken one; none = they pass. */
export function retrievalFailures(
  expected: EvalRetrievalExpectations | undefined,
  retrievals: readonly RagCallRecord[],
): readonly string[] {
  if (expected === undefined) return [];
  const ids = idsOf(retrievals);
  const sources = sourcesOf(retrievals);
  const required = expected.requiredDocIds ?? [];
  const found = required.filter((id) => ids.has(id));
  const failures = [
    ...required.filter((id) => !ids.has(id)).map((id) => `${id} not retrieved (required)`),
    ...(expected.requiredSources ?? [])
      .filter((source) => !sources.has(source))
      .map((source) => `no passage of ${source} retrieved (required)`),
    ...(expected.forbiddenDocIds ?? [])
      .filter((id) => ids.has(id))
      .map((id) => `${id} retrieved (forbidden)`),
  ];
  const { minRecallAtK: minimum } = expected;
  if (minimum !== undefined && required.length > 0 && found.length / required.length < minimum)
    failures.push(
      `recall ${String(found.length)}/${String(required.length)} of the required passages, under ${String(minimum)}`,
    );
  return failures;
}
