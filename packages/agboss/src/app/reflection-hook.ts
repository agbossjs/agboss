import { errorRecordOf } from "../core/error-record.js";
import { CostReport } from "../finops/usage.js";
import { carriedRecordsOf } from "../flow/runtime/carried-records.js";
import { unrecordedSpendOf } from "../flow/runtime/node-runner.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { EndedRunFacts, LateRunFacts, ReflectedStep } from "../reflection/run-facts.js";
import type { AppDeps } from "./app-deps.js";
import { currentDryRunScope } from "./dry-run-scope.js";
import { pausesOf } from "./ended-expectations.js";
import type { HistoryEnd } from "./execution-history.js";
import type { RecordedState } from "./recorded-state.js";
import { executionEventAt } from "./run-events.js";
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

/** How long the run ran, the time somebody was asked left out; `undefined` when its pauses could not be read. */
async function activeMsOf(
  deps: AppDeps,
  state: TreeState,
  times: { readonly startedAt: Date; readonly endedAt: Date },
): Promise<number | undefined> {
  const window = { startMs: times.startedAt.getTime(), endMs: times.endedAt.getTime() };
  try {
    const pauses = await pausesOf(deps, state, deps.executionHistory);
    return window.endMs - window.startMs - pauseWaitOf(pauses, window);
  } catch {
    return undefined;
  }
}

/**
 * Hands the reflection recorder (#1664) the facts of a root that ended or rests at a pause: its checkpoint's steps and spend,
 * those of the visit that ended it, the instance's build and profile. A no-op when the instance does not record, and for a dry run (#1620). Nothing here
 * waits for a store: the thread's owner and the time of the pauses are read by the recorder, in the background.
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
  reflection.recordEnded(run, async () => ({
    ...(await ownerFactsOf(deps, thread)),
    durationMs: await activeMsOf(deps, state, { startedAt, endedAt: now }),
  }));
}
