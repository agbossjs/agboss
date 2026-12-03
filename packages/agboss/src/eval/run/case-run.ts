import type { AppDeps } from "../../app/app-deps.js";
import type { AssembledWorkflow } from "../../workflow.js";
import { ExecutionStatus, type AnyTenantApp, type ExecutionOutput } from "../../app/types.js";
import { storedJudgedOutput, storedStartLine } from "../../pii/final-output-mask.js";
import type { ApplicationStart } from "../../application/application-starts.js";
import { usd } from "../../units/index.js";
import { turnsOfCase, type EvalCase, type EvalTurn } from "../suite/cases.js";
import {
  CheckStatus,
  EvalCascade,
  checksOf,
  isJudgeCheck,
  toolsOf,
  type EvalCheck,
} from "../suite/checks.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { caseContextValuesOf, type CaseContextValues } from "./case-frame.js";
import { runTurns } from "./case-turns.js";
import { hooksOf, runHooks } from "./attempt-hooks.js";
import { writeCaseHistory } from "./case-history.js";
import { runJudgeCheck, type JudgedTurn } from "./judge-check.js";
import {
  METAMORPHIC_CHECK,
  TRAJECTORY_CHECK,
  EvalCheckKind,
  EvalRunMode,
  type EvalCheckResult,
  type EvalRunResult,
} from "./report.js";
import { trajectoryFailures } from "./trajectory.js";
import { runMetamorphicCheck, variantCountsOf } from "./metamorphic.js";
import { runTraceOf } from "./run-trace.js";
import { failedRunOf, spendOf, statusMismatchOf } from "./case-result.js";
import { nameOf } from "../../components/name-of.js";

/**
 * One run of one case (#396 PR 2): a thread of its own — its `history` written, its `turns` run in
 * order through the application (`app.execute`, the case's `tenant` / `execution` validated as
 * there) — then the checks on the last turn, in order, under the suite's cascade.
 */

/** Which run of a case, on which thread, for whom. */
interface RunIds {
  readonly run: number;
  readonly threadId: string;
  readonly tenantId: string;
}

/** What every run of a suite runs on. */
export interface SuiteRunParts {
  readonly app: AnyTenantApp;
  /** The run dependencies of the workflow the suite's start opens. */
  readonly deps: AppDeps;
  /** The workflow as assembled (a profile applied): what the artifact's header reads. */
  readonly bundle: AssembledWorkflow;
  readonly start: ApplicationStart;
  readonly suite: EvalSuiteMeta;
  readonly newThreadId: () => string;
  /** `--metamorphic` (#396 PR 7): each case's variants run too, after its checks. */
  readonly isMetamorphic?: boolean;
  /** `FastGate` stops at the first failure, of a run and of a variant, and runs no variants of a failed case (#864). */
  readonly mode: EvalRunMode;
}

/** The name of a check in reports. */
export const checkNameOf = (check: EvalCheck): string =>
  isJudgeCheck(check) ? nameOf(check.judge) : TRAJECTORY_CHECK;

/** What a check is: the tools expectations, or a judge. */
const kindOf = (check: EvalCheck): EvalCheckKind =>
  isJudgeCheck(check) ? EvalCheckKind.Judge : EvalCheckKind.Tools;

async function runCheck(
  parts: SuiteRunParts,
  written: EvalCase,
  check: EvalCheck,
  turn: JudgedTurn,
): Promise<EvalCheckResult> {
  if (isJudgeCheck(check))
    return runJudgeCheck(parts.deps, check.judge, turn, parts.suite.modelProvider);
  const failures = trajectoryFailures(toolsOf(parts.suite.tools, written.tools), turn.toolCalls);
  const kind = EvalCheckKind.Tools;
  if (failures.length === 0) return { check: TRAJECTORY_CHECK, kind, status: CheckStatus.Passed };
  return { check: TRAJECTORY_CHECK, kind, status: CheckStatus.Failed, reason: failures.join("; ") };
}

/** The suite's checks, then the case's own judges, under the cascade. */
async function runChecks(
  parts: SuiteRunParts,
  written: EvalCase,
  turn: JudgedTurn,
  isEndExpected: boolean,
): Promise<readonly EvalCheckResult[]> {
  const results: EvalCheckResult[] = [];
  let failed: string | undefined;
  const isStopping = (): boolean =>
    failed !== undefined && parts.suite.cascade === EvalCascade.StopAtFirstFailure;
  // a run that ends as the case expects (not `Finished`) has no finish output to judge
  const toRun = checksOf(parts.suite, written).filter(
    (check) => !isEndExpected || !isJudgeCheck(check),
  );
  for (const check of toRun) {
    if (isStopping()) {
      results.push({
        check: checkNameOf(check),
        kind: kindOf(check),
        status: CheckStatus.Skipped,
        skippedBy: failed,
      });
      continue;
    }
    const result = await runCheck(parts, written, check, turn);
    if (result.status === CheckStatus.Failed) failed ??= result.check;
    results.push(result);
  }
  // FastGate: a case that failed runs no variants, under any cascade
  const skippedBy = parts.mode === EvalRunMode.FastGate || isStopping() ? failed : undefined;
  const metamorphic = await metamorphicResultOf(parts, written, turn, skippedBy);
  return metamorphic === undefined ? results : [...results, metamorphic];
}

/**
 * `--metamorphic` (#396 PR 7), after every other check — the costliest, the variants' runs:
 * skipped when the cascade stopped at `skippedBy`; none for a case without variants.
 */
async function metamorphicResultOf(
  parts: SuiteRunParts,
  written: EvalCase,
  turn: JudgedTurn,
  skippedBy: string | undefined,
): Promise<EvalCheckResult | undefined> {
  if (parts.isMetamorphic !== true || (written.variants?.length ?? 0) === 0) return undefined;
  if (skippedBy !== undefined)
    return {
      check: METAMORPHIC_CHECK,
      kind: EvalCheckKind.Metamorphic,
      status: CheckStatus.Skipped,
      skippedBy,
      metrics: variantCountsOf(written.variants?.length ?? 0, 0),
    };
  return (await runMetamorphicCheck(parts, written, turn.values, turn.toolCalls)).result;
}

// the task line and the output are the stored ones: the judge's model sees a token or a mask, never a raw
// sensitive value (#1301, #1328)
const judgedTurnOf = async (
  parts: SuiteRunParts,
  lastTurn: EvalTurn | undefined,
  last: ExecutionOutput,
  values: CaseContextValues,
): Promise<JudgedTurn> => ({
  executionId: last.executionId,
  threadId: last.threadId,
  values,
  finish: last.finish,
  output: await storedJudgedOutput(parts.deps, last.finish?.name, last.output),
  task: await storedStartLine(parts.deps, parts.start.name, lastTurn?.input),
  toolCalls: last.toolCalls,
});

/**
 * One run of a case: its result, every check that ran passed or not. The `beforeAttempt` hooks run
 * ahead of it (one that throws fails the run before it starts), the `afterAttempt` hooks after it
 * always — also when it failed — and one that throws fails a run that passed.
 */
export async function runCaseOnce(
  parts: SuiteRunParts,
  written: EvalCase,
  run: number,
): Promise<EvalRunResult> {
  const values = caseContextValuesOf(parts.deps, written);
  const threadId = parts.newThreadId();
  const ids = { run, threadId, tenantId: values.tenant.tenantId };
  const attempt = { case: written.name, run };
  const notStarted = await runHooks(
    hooksOf(parts, written, "beforeAttempt"),
    attempt,
    "beforeAttempt",
  );
  let ran: EvalRunResult;
  try {
    ran =
      notStarted === undefined
        ? await runAttempt(parts, written, { values, ids })
        : failedRunOf(ids, notStarted, usd(0));
  } catch (error) {
    // the run broke for a reason of its own: the cleanup still happens, and it is the one that is thrown
    await runHooks(hooksOf(parts, written, "afterAttempt"), attempt, "afterAttempt");
    throw error;
  }
  const notCleaned = await runHooks(
    hooksOf(parts, written, "afterAttempt"),
    attempt,
    "afterAttempt",
  );
  if (notCleaned === undefined || ran.error !== undefined) return ran;
  return { ...ran, passed: false, error: notCleaned };
}

/** The run itself: the thread, the turns, the checks. */
async function runAttempt(
  parts: SuiteRunParts,
  written: EvalCase,
  context: { readonly values: CaseContextValues; readonly ids: RunIds },
): Promise<EvalRunResult> {
  const { values, ids } = context;
  const { run, threadId } = ids;
  await writeCaseHistory(
    parts.deps,
    { tenantId: values.tenant.tenantId, threadId },
    written.history ?? [],
  );
  const turns = await runTurns(parts, written, { threadId, values });
  if (turns.kind === "failed") return failedRunOf(ids, turns.error, turns.spentUsd);
  const { last } = turns;
  const turn = await judgedTurnOf(parts, turnsOfCase(written).at(-1), last, values);
  const expected = written.expectedStatus ?? ExecutionStatus.Finished;
  if (last.status !== expected)
    return failedRunOf(ids, statusMismatchOf(last, expected), turns.spentUsd, {
      executionId: last.executionId,
      trace: await runTraceOf(parts, last),
    });
  const checks = await runChecks(parts, written, turn, expected !== ExecutionStatus.Finished);
  const trace = await runTraceOf(parts, last);
  return {
    run,
    threadId,
    tenantId: values.tenant.tenantId,
    executionId: last.executionId,
    ...(last.finish === undefined ? {} : { finish: last.finish.name }),
    passed: checks.every((check) => check.status === CheckStatus.Passed),
    checks,
    ...spendOf(turns.spentUsd, checks),
    ...(trace === undefined ? {} : { trace }),
  };
}
