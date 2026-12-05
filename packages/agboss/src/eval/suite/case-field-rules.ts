import { violation, type RuleViolation } from "../../graph/rule-error.js";
import { expectedErrorCodeOf } from "./expected-error.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";
import { retrievalProblemOf } from "./retrieval-expectations.js";

/** The rules of what a case's own fields say, whatever kind of suite it is in. */

/** `[eval.bad-retrieval]`: a case's `retrieval` expectations that cannot be met or mean nothing (#887). */
function badRetrievals(meta: EvalSuiteMeta): RuleViolation[] {
  return meta.cases.flatMap((written) => {
    if (written.retrieval === undefined) return [];
    const problem = retrievalProblemOf(written.retrieval);
    if (problem === undefined) return [];
    const message = `${meta.name}: case "${written.name}" — retrieval: ${problem}`;
    return [violation("eval.bad-retrieval", message, [meta.name])];
  });
}

/**
 * `[eval.expected-error-invalid]` (#886): `expectedError` is one error code, never beside `expectedStatus`
 * (a case ends in a status or in an error), and a workflow case's — a node's run has no last turn to fail.
 */
export function expectedErrorViolations(meta: EvalSuiteMeta): RuleViolation[] {
  return meta.cases.flatMap((written) => {
    if (written.expectedError === undefined) return [];
    const code = expectedErrorCodeOf(written);
    const why =
      meta.start === undefined
        ? "a suite of one node has no last turn to fail: expectedError is a workflow case's"
        : written.expectedStatus !== undefined
          ? "expectedError and expectedStatus are exclusive: a case ends in one or the other"
          : typeof code !== "string" || code.trim() === ""
            ? 'expectedError is an error code ("step.pause-expired") or the error class that carries one'
            : undefined;
    if (why === undefined) return [];
    return [
      violation("eval.expected-error-invalid", `${meta.name}: case "${written.name}" — ${why}`, [
        meta.name,
      ]),
    ];
  });
}

/** Every violation of the fields of the suite's cases. */
export const caseFieldViolations = (meta: EvalSuiteMeta): RuleViolation[] => [
  ...badRetrievals(meta),
  ...expectedErrorViolations(meta),
];
