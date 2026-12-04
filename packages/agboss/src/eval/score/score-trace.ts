import { requireApplication } from "../../application/application.js";
import type { BuiltApplication } from "../../application/create-app.js";
import { startsOfApplication } from "../../application/application-starts.js";
import type { AppDeps } from "../../app/app-deps.js";
import type { Class } from "../../components/injection.js";
import type { PromptLoader } from "../../components/prompt-render.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";
import { nameOf } from "../../components/name-of.js";
import { checkEvalSuite } from "../suite/check-suite.js";
import { CheckStatus, EvalCascade, toolsOf } from "../suite/checks.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { criterionLoaderOf } from "../judge-gate/judge-world.js";
import { EvalCheckKind, TRAJECTORY_CHECK } from "../run/report.js";
import { threadTrajectoryFailures } from "../run/trajectory.js";
import { judgeCheckOf, reasonOf, type TraceJudging } from "./score-judging.js";
import {
  TRACE_SCORE_KIND,
  TRACE_SCORE_SCHEMA_VERSION,
  TraceCheckSkip,
  type TraceCheckScore,
  type TraceScore,
} from "./score-types.js";

/**
 * One kept execution scored against the checks of an `@EvalSuite` (#865), no model re-run: the
 * execution already ran, its record is what the checks read. The checks are the suite's own — its
 * `tools` expectations over the execution's tool calls ($0), then its `@Judge` classes: a code judge
 * is $0 too, a model judge costs and runs only when `isJudged` lets it, within the spend meter. A
 * case's own expectations are not applied: a production trace is no case.
 */

/** A suite on a built application, ready to score the executions of its workflow. */
export interface TraceScorer {
  /** What a scoring reads of the suite: its name, its tools expectations, its judges and how they cascade. */
  readonly suite: Pick<EvalSuiteMeta, "name" | "judges" | "tools" | "cascade" | "modelProvider">;
  /** The name of the workflow the suite's start opens: only its executions are scored. */
  readonly workflow: string;
  /** The run dependencies of that workflow: where a judge is built and run. */
  readonly deps: AppDeps;
  /** Renders a judge's criterion with the workflow's `promptVariables`. */
  readonly criterionLoader: () => PromptLoader;
}

/** The suite of `suite`, checked, with the workflow and run dependencies its start opens. */
export function traceScorerOf(built: BuiltApplication, suite: Class): TraceScorer {
  const { application } = built.assembled;
  const checked = checkEvalSuite(application, suite);
  const { modelProvider } = requireApplication(application, "scoreTraces").options;
  const pinned = checked.modelProvider ?? modelProvider;
  const meta = pinned === undefined ? checked : { ...checked, modelProvider: pinned };
  const start = startsOfApplication(application).find((found) => found.component === meta.start);
  const workflow = built.workflows.find((found) => found.deps.config.name === start?.workflow);
  if (start === undefined || workflow === undefined)
    throw new Error(`${meta.name}: its start is not built in ${built.assembled.name}`);
  return {
    suite: meta,
    workflow: workflow.deps.config.name,
    deps: workflow.deps,
    criterionLoader: criterionLoaderOf(built.assembled, workflow.deps.config.name, process.env),
  };
}

/** The `tools` check of the suite over the execution's own tool calls ($0); `undefined` when the suite states none. */
function toolsCheckOf(
  scorer: TraceScorer,
  record: ExecutionHistoryRecord,
  showText: boolean,
): TraceCheckScore | undefined {
  const expectations = toolsOf(scorer.suite.tools, undefined);
  if (expectations === undefined) return undefined;
  const failures = threadTrajectoryFailures(
    expectations,
    [{ turn: 0, calls: record.toolCalls }],
    [],
  );
  return failures.length === 0
    ? { check: TRAJECTORY_CHECK, kind: EvalCheckKind.Tools, status: CheckStatus.Passed }
    : {
        check: TRAJECTORY_CHECK,
        kind: EvalCheckKind.Tools,
        status: CheckStatus.Failed,
        ...reasonOf(record, TRAJECTORY_CHECK, failures.join("; "), showText),
      };
}

/** One kept execution scored against one suite. */
export async function scoreTrace(
  scorer: TraceScorer,
  record: ExecutionHistoryRecord,
  judging: TraceJudging,
): Promise<TraceScore> {
  const checks: TraceCheckScore[] = [];
  let spentTokens = 0;
  let failed: string | undefined;
  const isStopping = (): boolean =>
    failed !== undefined && scorer.suite.cascade === EvalCascade.StopAtFirstFailure;
  const tools = toolsCheckOf(scorer, record, judging.showText);
  if (tools !== undefined) {
    checks.push(tools);
    if (tools.status === CheckStatus.Failed) failed = tools.check;
  }
  for (const judge of scorer.suite.judges) {
    if (isStopping()) {
      checks.push({
        check: nameOf(judge),
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Skipped,
        skippedBecause: TraceCheckSkip.Cascade,
      });
      continue;
    }
    const { score, spentTokens: tokens } = await judgeCheckOf(scorer, judge, record, judging);
    spentTokens += tokens;
    checks.push(score);
    if (score.status === CheckStatus.Failed) failed ??= score.check;
  }
  const ran = checks.filter((check) => check.status !== CheckStatus.Skipped);
  return {
    kind: TRACE_SCORE_KIND,
    schemaVersion: TRACE_SCORE_SCHEMA_VERSION,
    suite: scorer.suite.name,
    tenantId: record.tenantId,
    executionId: record.executionId,
    workflow: record.workflow.name,
    startedAt: record.startedAt,
    status: record.status,
    passed:
      ran.length === 0 ? undefined : ran.every((check) => check.status === CheckStatus.Passed),
    checks,
    spentUsd: checks.reduce((sum, check) => sum + (check.spentUsd ?? 0), 0),
    spentTokens,
  };
}
