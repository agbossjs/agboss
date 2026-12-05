import type { RagSearchResultDto } from "../rag/dto.js";
import { verdict, wrongReceived, type MatcherContext, type Verdict } from "./matchers.js";
import {
  evaluateRetrieval,
  type RetrievalEvaluation,
  type RetrievalExpectation,
} from "./retrieval.js";

const RETRIEVAL = "a retrieval: the run of testUnit(SomeRag) or its results";

const resultsOf = (received: unknown): readonly RagSearchResultDto[] | undefined => {
  if (Array.isArray(received)) return received as readonly RagSearchResultDto[];
  if (typeof received !== "object" || received === null || !("output" in received))
    return undefined;
  const { output } = received;
  return Array.isArray(output) ? (output as readonly RagSearchResultDto[]) : undefined;
};

const describeEvaluation = (found: RetrievalEvaluation): string => {
  const parts = [
    found.recall === undefined ? undefined : `recall ${String(found.recall)}`,
    found.missingDocIds.length === 0 ? undefined : `missing ids ${found.missingDocIds.join(", ")}`,
    found.missingSources.length === 0
      ? undefined
      : `missing sources ${found.missingSources.join(", ")}`,
    found.forbiddenFound.length === 0
      ? undefined
      : `forbidden found ${found.forbiddenFound.join(", ")}`,
  ].filter((part) => part !== undefined);
  return `${parts.join("; ") || "nothing wrong"} (of ${String(found.considered)} results)`;
};

/** The retrieval matcher, registered by the setup file next to the workflow matchers. */
export const retrievalMatchers = {
  /** The retrieval of a knowledge base meets the expectation (`.not`: it does not). */
  toMatchRetrieval(
    this: MatcherContext,
    received: unknown,
    expected: RetrievalExpectation,
  ): Verdict {
    const results = resultsOf(received);
    if (results === undefined) return wrongReceived("toMatchRetrieval", RETRIEVAL);
    const found = evaluateRetrieval(results, expected);
    return verdict(
      this,
      found.pass,
      `a retrieval matching ${JSON.stringify(expected)}`,
      describeEvaluation(found),
    );
  },
};

/** The retrieval matcher, typed for `expect(…)` in tests. */
export interface RetrievalMatchers<R = unknown> {
  /** A knowledge base's results (a `testUnit(Rag)` run, or the list itself) meet the expectation. */
  toMatchRetrieval(expected: RetrievalExpectation): R;
}
