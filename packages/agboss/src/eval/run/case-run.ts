import type { BuiltApplication } from "../../application/create-app.js";
import type { IdGenerator } from "../../infrastructure/clock.js";
import type { AttemptTime } from "./attempt-time.js";
import type { SpendMeter } from "./spend-meter.js";
import type { AttemptBoundaries, AttemptWorld } from "./attempt-boundaries.js";
import type { AppDeps } from "../../app/app-deps.js";
import type { AssembledWorkflow } from "../../workflow.js";
import { ExecutionStatus, type AnyTenantApp } from "../../app/types.js";
import type { ApplicationStart } from "../../application/application-starts.js";
import { turnsOfCase, type EvalCase } from "../suite/cases.js";
import {
  CheckStatus,
  EvalCascade,
  checksOf,
  isJudgeCheck,
  isRetrievalCheck,
  toolsOf,
  type EvalCheck,
} from "../suite/checks.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { type CaseContextValues } from "./case-frame.js";
import { runTurns } from "./case-turns.js";
import { expectedErrorCodeOf } from "../suite/expected-error.js";
import { turnsStoppedRunOf } from "./case-expected-error.js";
import { writeCaseHistory } from "./case-history.js";
import type { PromptLoader } from "../../components/prompt-render.js";
import { runJudgeCheck, type JudgedTurn } from "./judge-check.js";
import type { EvalReplay } from "../replay/session.js";
import { judgedTurnOf } from "./judged-thread.js";
import { judgedSnapshotOf } from "./judged-snapshot.js";
import {
  TRAJECTORY_CHECK,
  RETRIEVAL_CHECK,
  EvalCheckKind,
  EvalRunMode,
  type EvalCheckResult,
  type EvalRunResult,
} from "./report.js";
import { threadTrajectoryFailures } from "./trajectory.js";
import { metamorphicResultOf } from "./metamorphic.js";
import { observedOf } from "./observed.js";
import type { EvalObserved } from "../suite/variant-relation.js";
import { retrievalFailures } from "../suite/retrieval-expectations.js";
import { runTraceOf } from "./run-trace.js";
import { deterministicResult, failedRunOf, spendOf, statusMismatchOf } from "./case-result.js";
import { nameOf } from "../../components/name-of.js";

/**
 * One run of one case (#396 PR 2): a thread of its own — its `history` written, its `turns` run in
 * order through the application (`app.execute`, the case's `tenant` / `execution` validated as
 * there) — then the checks, in order, under the suite's cascade: the tools' over every turn (#886),
 * the judges' on the last.
 */

/** Which run of a case, on which thread, for whom. */
export interface RunIds {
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
  /** Every attempt (a run, a variant) runs on an instance of its own built from this one (#884); absent: on `app`. */
  readonly isolation?: { readonly built: BuiltApplication; readonly idGenerator?: IdGenerator };
  /** How the suite's attempts meet what lies outside the process (#884). */
  readonly boundaries?: AttemptBoundaries;
  /** The attempt's own world, made of them. */
  readonly world?: AttemptWorld;
  /** The attempt's virtual business clock and what its executions did meanwhile, when the case scripts time (#886). */
  readonly time?: AttemptTime;
  /** The suite's spend meter (#884). */
  readonly meter?: SpendMeter;
  /** The worker the case runs on (`--concurrency`, #864); absent: the only one. */
  readonly workerId?: string;
  /** Renders a judge's criterion with the start's workflow's `promptVariables` (#871); absent: no variables. */
  readonly criterionLoader?: () => PromptLoader;
  /** `--replay-unchanged` (#863): a model judge's verdict may be satisfied from the replay cache. */
  readonly replay?: EvalReplay;
}

/** The name of a check in reports. */
export const checkNameOf = (check: EvalCheck): string => {
  if (isJudgeCheck(check)) return nameOf(check.judge);
  return isRetrievalCheck(check) ? RETRIEVAL_CHECK : TRAJECTORY_CHECK;
};

/** What a check is: the tools expectations, or a judge. */
const kindOf = (check: EvalCheck): EvalCheckKind => {
  if (isJudgeCheck(check)) return EvalCheckKind.Judge;
  return isRetrievalCheck(check) ? EvalCheckKind.Retrieval : EvalCheckKind.Tools;
};

async function runCheck(
  parts: SuiteRunParts,
  written: EvalCase,
  check: EvalCheck,
  turn: JudgedTurn,
  run: number,
): Promise<EvalCheckResult> {
  if (isJudgeCheck(check))
    return runJudgeCheck(
      parts.deps,
      check.judge,
      turn,
      parts.suite.modelProvider,
      parts.criterionLoader?.(),
      parts.replay === undefined
        ? undefined
        : {
            replay: parts.replay,
            suite: parts.suite.name,
            caseName: written.name,
            run,
            attempt: parts.world,
          },
    );
  if (isRetrievalCheck(check)) {
    const failures = retrievalFailures(written.retrieval, turn.retrievals);
    return deterministicResult(RETRIEVAL_CHECK, EvalCheckKind.Retrieval, failures);
  }
  const failures = threadTrajectoryFailures(
    toolsOf(parts.suite.tools, written.tools),
    turn.toolCallsByTurn,
    turnsOfCase(written).map((one) => one.tools),
  );
  return deterministicResult(TRAJECTORY_CHECK, EvalCheckKind.Tools, failures);
}

/** The suite's checks, then the case's own judges, under the cascade. */
async function runChecks(
  parts: SuiteRunParts,
  written: EvalCase,
  turn: JudgedTurn,
  ended: {
    readonly isEndExpected: boolean;
    readonly observed: EvalObserved;
    readonly run: number;
  },
): Promise<readonly EvalCheckResult[]> {
  const { isEndExpected } = ended;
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
    const result = await runCheck(parts, written, check, turn, ended.run);
    if (result.status === CheckStatus.Failed) failed ??= result.check;
    results.push(result);
  }
  // FastGate: a case that failed runs no variants, under any cascade
  const skippedBy = parts.mode === EvalRunMode.FastGate || isStopping() ? failed : undefined;
  const metamorphic = await metamorphicResultOf(
    parts,
    written,
    { turn, observed: ended.observed, run: ended.run },
    skippedBy,
  );
  return metamorphic === undefined ? results : [...results, metamorphic];
}

/** The run itself: the thread, the turns, the checks. */
export async function runAttempt(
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
  const turns = await runTurns(parts, written, { threadId, values, run });
  const expectedError = expectedErrorCodeOf(written);
  if (turns.kind === "failed" || expectedError !== undefined)
    return turnsStoppedRunOf(ids, turns, expectedError);
  const { last } = turns;
  const turn = await judgedTurnOf(parts.deps, parts.start.name, { written, turns, values });
  const expected = written.expectedStatus ?? ExecutionStatus.Finished;
  if (last.status !== expected)
    return failedRunOf(ids, statusMismatchOf(last, expected), turns.spentUsd, {
      executionId: last.executionId,
      trace: await runTraceOf(parts, last),
      tokens: turns.spentTokens,
    });
  const checks = await runChecks(parts, written, turn, {
    isEndExpected: expected !== ExecutionStatus.Finished,
    observed: observedOf(last),
    run,
  });
  const trace = await runTraceOf(parts, last);
  const hasJudge = checks.some((check) => check.kind === EvalCheckKind.Judge);
  return {
    run,
    threadId,
    tenantId: values.tenant.tenantId,
    executionId: last.executionId,
    ...(last.finish === undefined ? {} : { finish: last.finish.name }),
    passed: checks.every((check) => check.status === CheckStatus.Passed),
    checks,
    ...spendOf(turns.spentUsd, checks),
    executionTokens: turns.spentTokens,
    ...(trace === undefined ? {} : { trace }),
    observed: observedOf(last),
    // what the judges were shown, so a judge can be run again on it with no agent run (#871)
    ...(hasJudge ? { judged: await judgedSnapshotOf(turn, parts.deps.pii?.observability) } : {}),
  };
}
