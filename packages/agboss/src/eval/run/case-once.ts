import { inTenant } from "../../flow/context/tenant-scope.js";
import { usd } from "../../units/index.js";
import type { EvalCase } from "../suite/cases.js";
import { hooksOf, runHooks } from "./attempt-hooks.js";
import { attemptOf, withAttemptApp } from "./attempt-scope.js";
import { caseContextValuesOf } from "./case-frame.js";
import { failedRunOf } from "./case-result.js";
import { runAttempt, type RunIds, type SuiteRunParts } from "./case-run.js";
import type { EvalRunResult } from "./report.js";

/**
 * One run of a case: its result, every check that ran passed or not. The `beforeAttempt` hooks run
 * ahead of it (one that throws fails the run before it starts), the `afterAttempt` hooks after it
 * always — also when it failed — and one that throws fails a run that passed.
 */
export async function runCaseOnce(
  suiteParts: SuiteRunParts,
  written: EvalCase,
  run: number,
): Promise<EvalRunResult> {
  const attempt = attemptOf(
    suiteParts.suite.name,
    { case: written.name, run, seed: written.given?.seed },
    suiteParts.workerId,
  );
  const hooks = (phase: "beforeAttempt" | "afterAttempt") => hooksOf(suiteParts, written, phase);
  const notStarted = await runHooks(hooks("beforeAttempt"), attempt, "beforeAttempt");
  let ran: EvalRunResult;
  try {
    ran =
      notStarted === undefined
        ? await withAttemptApp(suiteParts, written, {
            run: async (parts) => withoutLeftovers(parts, await runAttemptOn(parts, written, run)),
            refused: (error, before) => ({
              ...(before ?? failedRunOf(idsOf(suiteParts, written, run), error, usd(0))),
              passed: false,
              error,
            }),
          })
        : failedRunOf(idsOf(suiteParts, written, run), notStarted, usd(0));
  } catch (error) {
    // the run broke for a reason of its own: the cleanup still happens, and it is the one that is thrown
    await runHooks(hooks("afterAttempt"), attempt, "afterAttempt");
    throw error;
  }
  const notCleaned = await runHooks(hooks("afterAttempt"), attempt, "afterAttempt");
  if (notCleaned === undefined || ran.error !== undefined) return ran;
  return { ...ran, passed: false, error: notCleaned };
}

/**
 * A run that passed and left an answer of the case's `given` untaken fails (#862, #884): the world the case wrote is not
 * the one it ran in. With `--replay-unchanged` a step answered from the cache makes no call, so nothing can be said.
 */
function withoutLeftovers(parts: SuiteRunParts, ran: EvalRunResult): EvalRunResult {
  const unused = ran.passed && parts.replay === undefined ? parts.world?.unused() : undefined;
  return unused === undefined ? ran : { ...ran, passed: false, error: unused };
}

const idsOf = (parts: SuiteRunParts, written: EvalCase, run: number): RunIds => ({
  run,
  threadId: parts.newThreadId(),
  tenantId: caseContextValuesOf(parts.deps, written).tenant.tenantId,
});

function runAttemptOn(
  parts: SuiteRunParts,
  written: EvalCase,
  run: number,
): Promise<EvalRunResult> {
  const values = caseContextValuesOf(parts.deps, written);
  const ids = { run, threadId: parts.newThreadId(), tenantId: values.tenant.tenantId };
  return inTenant(values.tenant.tenantId, () => runAttempt(parts, written, { values, ids }));
}
