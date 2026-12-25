import type { GuardrailDecisionRecord, JudgeVerdictRecord } from "../flow/runtime/step-records.js";
import type { ReflectedStep } from "./run-facts.js";

/**
 * What the judges and guardrails of a run decided (#1664). A judge or guardrail whose own model call failed gave no answer
 * (`isCallFailure`): it is no verdict and no decision, and never counts for or against the run.
 */

/** The verdicts the judges of a visit gave. */
const verdictsOf = (step: ReflectedStep): readonly JudgeVerdictRecord[] =>
  step.judgeVerdicts.filter((verdict) => verdict.isCallFailure !== true);

/** The decisions of a visit's guardrails that blocked. */
export const blocksOf = (step: ReflectedStep): readonly GuardrailDecisionRecord[] =>
  step.guardrailDecisions.filter(
    (decision) => decision.isBlocked && decision.isCallFailure !== true,
  );

/** How a visit was judged: the retries its judges caused (the attempts after the first) and whether they failed the last one. */
export interface VisitJudging {
  readonly retries: number;
  readonly hasFailed: boolean;
}

/** How the visit was judged; `undefined` when no judge gave a verdict. */
export function visitJudgingOf(step: ReflectedStep): VisitJudging | undefined {
  const verdicts = verdictsOf(step);
  if (verdicts.length === 0) return undefined;
  const last = Math.max(...verdicts.map((verdict) => verdict.attempt));
  return {
    retries: last,
    hasFailed: verdicts.some((verdict) => verdict.attempt === last && !verdict.passed),
  };
}

/** Whether the judges passed the run (`true`), failed one of its visits (`false`), or gave no verdict (`undefined`). */
export function isRunJudgedOk(steps: readonly ReflectedStep[]): boolean | undefined {
  const judged = steps.map(visitJudgingOf).filter((one) => one !== undefined);
  return judged.length === 0 ? undefined : !judged.some((one) => one.hasFailed);
}
