import type { RagSearchResultDto } from "../rag/dto.js";
import { TestSetupError } from "./errors.js";
export type { RagFixtureDocument } from "./units/unit-rag-documents.js";

/**
 * What a knowledge base's retrieval has to show (#996): the shared contract of a test
 * (`expect(run).toMatchRetrieval(…)`) and of an eval case. Everything it names is read from the
 * first `k` results (all of them without `k`).
 */
export interface RetrievalExpectation {
  /** Passages (by `id`) that must be among the results: all of them, or `minRecallAtK` of them. */
  readonly requiredDocIds?: readonly string[];
  /** Every one of these `source`s must be among the results. */
  readonly requiredSources?: readonly string[];
  /** None of these passages (by `id`) may be among the results. */
  readonly forbiddenDocIds?: readonly string[];
  /** The share of `requiredDocIds` that must be found, in `(0, 1]`; without it, all of them. */
  readonly minRecallAtK?: number;
  /** Only the first `k` results count. */
  readonly k?: number;
}

/** The verdict of `evaluateRetrieval`, with what it found. */
export interface RetrievalEvaluation {
  readonly pass: boolean;
  /** Found `requiredDocIds` over all of them; `undefined` when none are required. */
  readonly recall?: number;
  readonly missingDocIds: readonly string[];
  readonly missingSources: readonly string[];
  /** The `forbiddenDocIds` that are among the results. */
  readonly forbiddenFound: readonly string[];
  /** How many results counted. */
  readonly considered: number;
}

const setupError = (message: string): TestSetupError => new TestSetupError({ message });

function checkedExpectation(expected: RetrievalExpectation): void {
  const { k, minRecallAtK, requiredDocIds } = expected;
  if (k !== undefined && (!Number.isInteger(k) || k < 1))
    throw setupError(`RetrievalExpectation: k is a positive integer, got ${String(k)}`);
  if (minRecallAtK === undefined) return;
  if (requiredDocIds === undefined || requiredDocIds.length === 0)
    throw setupError("RetrievalExpectation: minRecallAtK needs a non-empty requiredDocIds");
  if (!(minRecallAtK > 0 && minRecallAtK <= 1))
    throw setupError(
      `RetrievalExpectation: minRecallAtK is in (0, 1], got ${String(minRecallAtK)}`,
    );
}

/** `found / required`, or `undefined` when nothing is required. */
const recallOf = (required: readonly string[], missing: readonly string[]): number | undefined =>
  required.length === 0 ? undefined : (required.length - missing.length) / required.length;

/** Whether the share found is enough: all of it, or `minRecallAtK`. */
const recallEnough = (recall: number | undefined, minRecallAtK: number | undefined): boolean =>
  recall === undefined || (minRecallAtK === undefined ? recall === 1 : recall >= minRecallAtK);

/**
 * Judges a retrieval by an expectation: a pure function, with no test framework in it. A malformed
 * expectation (`minRecallAtK` without `requiredDocIds` or outside `(0, 1]`, a `k` below 1) is a
 * `TestSetupError`, never a pass.
 */
export function evaluateRetrieval(
  results: readonly RagSearchResultDto[],
  expected: RetrievalExpectation,
): RetrievalEvaluation {
  checkedExpectation(expected);
  const top = expected.k === undefined ? results : results.slice(0, expected.k);
  const ids = new Set(top.flatMap(({ id }) => (id === undefined ? [] : [id])));
  const sources = new Set(top.map(({ source }) => source));
  const required = [...new Set(expected.requiredDocIds ?? [])];
  const missingDocIds = required.filter((id) => !ids.has(id));
  const missingSources = (expected.requiredSources ?? []).filter((source) => !sources.has(source));
  const forbiddenFound = (expected.forbiddenDocIds ?? []).filter((id) => ids.has(id));
  const recall = recallOf(required, missingDocIds);
  return {
    pass:
      recallEnough(recall, expected.minRecallAtK) &&
      missingSources.length === 0 &&
      forbiddenFound.length === 0,
    ...(recall === undefined ? {} : { recall }),
    missingDocIds,
    missingSources,
    forbiddenFound,
    considered: top.length,
  };
}
