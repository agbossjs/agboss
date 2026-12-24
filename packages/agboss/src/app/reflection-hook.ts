import { errorRecordOf } from "../core/error-record.js";
import { CostReport } from "../finops/usage.js";
import { carriedRecordsOf } from "../flow/runtime/carried-records.js";
import { unrecordedSpendOf } from "../flow/runtime/node-runner.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { EndedRunFacts, LateRunFacts, ReflectedStep } from "../reflection/run-facts.js";
import { launchNodesOf } from "../reflection/run-pauses.js";
import type { AppDeps } from "./app-deps.js";
import { currentDryRunScope } from "./dry-run-scope.js";
import type { HistoryEnd } from "./execution-history.js";
import type { RecordedState } from "./recorded-state.js";
import { executionEventAt } from "./run-events.js";
import { treePausesOf } from "./run-pauses.js";
import type { TreeState } from "./tree-move-types.js";
import { pauseWaitOf } from "./tree-summary.js";

/** The build and profile of an instance that names none: what its rollups are keyed by (#1664). */
const NO_BUILD = "unknown";
const NO_PROFILE = "base";

/** The build and profile the instance runs. */
export function identityOf(
  deps: Pick<AppDeps, "expectations">,
): Pick<EndedRunFacts, "buildId" | "profile"> {
  const identity = deps.expectations?.identity();
  return { buildId: identity?.buildId ?? NO_BUILD, profile: identity?.profile ?? NO_PROFILE };
}

/** What a rollup reads of a step: the rest of its record is not held while the rollup waits for its store. */
const reflectedStepOf = (step: ExecutionStepRecord): ReflectedStep => ({
  step: step.step,
  error: step.error,
  judgeVerdicts: step.judgeVerdicts,
  guardrailDecisions: step.guardrailDecisions,
  spend: step.spend,
  startedAt: step.startedAt,
  endedAt: step.endedAt,
});

/**
 * The run's visits and spend: its checkpoint's, and those of the visit that ended it — a failure no side path took is in no
 * checkpoint, its step travels on the error (`failureCarryingStep`), as an ended child's does.
 */
function workOf(
  values: RecordedState,
  end: HistoryEnd,
): { readonly steps: readonly ReflectedStep[]; readonly spend: CostReport } {
  const failed = carriedRecordsOf(end.error).steps;
  const kept = CostReport.fromUsage([...values.usage, ...(end.lostUsage ?? [])]);
  const unkept =
    failed.length === 0
      ? CostReport.fromUsage(unrecordedSpendOf(end.error))
      : CostReport.sum(failed.map((step) => step.spend));
  return {
    steps: [...values.stepRecords, ...failed].map(reflectedStepOf),
    spend: CostReport.sum([kept, unkept]),
  };
}

/** The thread's owner, or that it could not be read: then the run leaves no sample an erasure by owner would miss. */
export async function ownerFactsOf(
  { turns }: Pick<AppDeps, "turns">,
  run: { readonly workflow: string; readonly tenantId: string; readonly threadId: string },
): Promise<LateRunFacts> {
  try {
    return { ownerId: (await turns.threadOwner(run.workflow, run.tenantId, run.threadId))?.owner };
  } catch {
    return { isOwnerUnknown: true };
  }
}

/** The pauses of a tree that ended and the time it ran without them; a run that rests, or whose pauses cannot be read, has neither. */
async function pauseFactsOf(
  deps: AppDeps,
  state: Pick<TreeState, "tenantId" | "runId">,
  run: Pick<EndedRunFacts, "startedAt" | "endedAt">,
  launched: ReadonlyMap<string, string>,
): Promise<LateRunFacts> {
  const window = { startMs: run.startedAt.getTime(), endMs: run.endedAt.getTime() };
  const wallMs = window.endMs - window.startMs;
  if (deps.pause === undefined) return { durationMs: wallMs };
  try {
    const { pauses, intervals } = await treePausesOf(deps.pause, state, launched);
    return { pauses, durationMs: wallMs - pauseWaitOf(intervals, window) };
  } catch {
    // the run still counts; never the error's text (a connection string is not a log line)
    const text = `the pauses of execution ${state.runId} could not be read: its rollup counts none`;
    const { tenantId, runId: executionId } = state;
    deps.log.warn("reflection.failed", text, { executionId, tenantId });
    return {};
  }
}

/**
 * Hands the reflection recorder (#1664) the facts of a root that ended or rests at a pause: its checkpoint's steps and spend,
 * those of the visit that ended it, the instance's build and profile. A no-op when the instance does not record, and for a dry run
 * (#1620). Nothing here waits for a store: the thread's owner and the tree's pauses are read by the recorder, in the background.
 */
export function reflectEnded(
  deps: AppDeps,
  state: TreeState,
  values: RecordedState,
  end: HistoryEnd,
  now: Date,
): void {
  const { reflection } = deps;
  // the recorder writes outside the run's scopes: a dry run's rollup would be in the instance's own store, not in its overlay
  if (reflection === undefined || currentDryRunScope() !== undefined) return;
  const startedAt = values.startedAt === "" ? now : new Date(values.startedAt);
  const run: EndedRunFacts = {
    tenantId: state.tenantId,
    executionId: state.runId,
    threadId: state.threadId,
    workflow: executionEventAt(state, deps).workflow.name,
    ...identityOf(deps),
    isShadowDryRun: false,
    status: end.status,
    startedAt,
    endedAt: now,
    durationMs: undefined,
    ...workOf(values, end),
    path: values.path,
    error: end.error === undefined ? undefined : errorRecordOf(end.error),
  };
  const thread = {
    workflow: deps.config.name,
    tenantId: state.tenantId,
    threadId: state.threadId,
  };
  const isResting = end.status === ExecutionHistoryStatus.Paused;
  const launched = launchNodesOf(values.children);
  reflection.recordEnded(run, async () => ({
    ...(await ownerFactsOf(deps, thread)),
    ...(isResting ? {} : await pauseFactsOf(deps, state, run, launched)),
  }));
}
