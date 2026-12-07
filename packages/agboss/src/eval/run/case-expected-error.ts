import type { TurnsOutcome } from "./case-turns.js";
import { deterministicResult, failedRunOf, spendOf } from "./case-result.js";
import { EvalCheckKind, type EvalRunError, type EvalRunResult } from "./report.js";

/**
 * A case that expects its last turn to fail (`expectedError`, #886): the run that does is a pass, the run that
 * does not — it ended, or failed with another code — is `execution.error-mismatch`. A run whose turns failed and
 * expects no error is the turn's failure as it was. Only codes are told, never an error's text.
 */

/** The name of the check of a case's `expectedError` in reports. */
export const EXPECTED_ERROR_CHECK = "expected-error";

const mismatchOf = (ended: string, expected: string): EvalRunError => ({
  code: "execution.error-mismatch",
  message: `${ended}, the case expects the error ${expected}`,
});

/** The result of a run whose turns failed, or ended where a case that expects an error did not want it. */
export function turnsStoppedRunOf(
  ids: { readonly run: number; readonly threadId: string; readonly tenantId: string },
  turns: TurnsOutcome,
  expected: string | undefined,
): EvalRunResult {
  if (turns.kind === "ended") {
    const { last } = turns;
    return failedRunOf(
      ids,
      mismatchOf(`the last turn ended ${last.status}`, expected ?? ""),
      turns.spentUsd,
      { executionId: last.executionId, tokens: turns.spentTokens },
    );
  }
  const { error, spentUsd, spentTokens } = turns;
  if (expected === undefined || turns.isLastTurn !== true)
    return failedRunOf(ids, error, spentUsd, { tokens: spentTokens });
  if (error.code !== expected)
    return failedRunOf(
      ids,
      mismatchOf(`the last turn failed with ${error.code}`, expected),
      spentUsd,
      {
        tokens: spentTokens,
      },
    );
  const checks = [deterministicResult(EXPECTED_ERROR_CHECK, EvalCheckKind.Tools, [])];
  return {
    ...ids,
    passed: true,
    checks,
    ...spendOf(spentUsd, checks),
    executionTokens: spentTokens,
  };
}
