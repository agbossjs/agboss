import { LimitError } from "../../core/error-families/limit-errors.js";
import { StepError } from "../../core/error-families/step-errors.js";
import { reportToFrame } from "../../finops/report-to-frame.js";
import type { UsageRecord } from "../../finops/usage.js";

/**
 * What a judge's failure fails its agent's step with: a budget limit and a code judge past its timeout
 * (`StepError.CodeTimeout`, #1462) as they are, anything else `StepError.Agent` with the error as its cause. The
 * limit and the step error carry the loop's spend (`usage`) and the judges' (`judged`); the timeout carries none, so
 * the judges' goes to the step.
 */
export const judgeFailureOf = (
  agent: string,
  usage: readonly UsageRecord[],
  error: unknown,
  judged: readonly UsageRecord[] = [],
): unknown => {
  if (error instanceof StepError.CodeTimeout) reportToFrame(judged);
  return error instanceof LimitError.Budget || error instanceof StepError.CodeTimeout
    ? error
    : new StepError.Agent({ agent, usage: [...usage, ...judged], cause: error });
};
