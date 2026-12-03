import type { EvalCase } from "../suite/cases.js";
import type { EvalAttempt } from "../suite/attempts.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { runHooks } from "./attempt-hooks.js";
import { usd } from "../../units/index.js";
import type { EvalRunResult } from "./report.js";

/** The run's result between the suite's and the case's hooks, as a workflow run has it (#1328d): a hook that throws fails the run. */
export async function hookOutcomeOf(
  meta: EvalSuiteMeta,
  written: EvalCase,
  attempt: EvalAttempt,
  run: () => Promise<EvalRunResult>,
): Promise<EvalRunResult> {
  const notStarted = await runHooks(
    [meta.beforeAttempt, written.beforeAttempt],
    attempt,
    "beforeAttempt",
  );
  let ran: EvalRunResult;
  try {
    ran =
      notStarted === undefined
        ? await run()
        : {
            run: attempt.run,
            threadId: "",
            passed: false,
            checks: [],
            error: notStarted,
            executionUsd: usd(0),
            judgeUsd: usd(0),
            totalUsd: usd(0),
          };
  } catch (error) {
    await runHooks([written.afterAttempt, meta.afterAttempt], attempt, "afterAttempt");
    throw error;
  }
  const notCleaned = await runHooks(
    [written.afterAttempt, meta.afterAttempt],
    attempt,
    "afterAttempt",
  );
  if (notCleaned === undefined || ran.error !== undefined) return ran;
  return { ...ran, passed: false, error: notCleaned };
}
