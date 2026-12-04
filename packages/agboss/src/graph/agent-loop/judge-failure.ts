import { LimitError } from "../../core/error-families/limit-errors.js";
import { StepError } from "../../core/error-families/step-errors.js";
import type { UsageRecord } from "../../finops/usage.js";

/**
 * What a judge's failure fails its agent's step with: a budget limit and a code judge past its timeout
 * (`StepError.CodeTimeout`, #1462) as they are, anything else `StepError.Agent` with the error as its cause.
 */
export const judgeFailureOf = (
  agent: string,
  usage: readonly UsageRecord[],
  error: unknown,
): unknown =>
  error instanceof LimitError.Budget || error instanceof StepError.CodeTimeout
    ? error
    : new StepError.Agent({ agent, usage: [...usage], cause: error });
