import { errorRecordOf } from "../core/error-record.js";
import { joinedSpend } from "../finops/pass-spend.js";
import { CostReport } from "../finops/usage.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import {
  currentShadowRun,
  notComparedAs,
  outcomeOf,
  type NotComparedReason,
  type ShadowRun,
} from "../experiments/shadow-run.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { isPreviewWithinHistory } from "../reflection/anomaly-sample.js";
import { pauseMomentsOf } from "../reflection/pause-events.js";
import type {
  EndedRunFacts,
  LateRunFacts,
  ReflectedStep,
  ReflectionSettings,
} from "../reflection/run-facts.js";
import { launchNodesOf } from "../reflection/run-pauses.js";
import type { AppDeps } from "./app-deps.js";
import { currentDryRunScope } from "./dry-run-scope.js";
import type { HistoryEnd } from "./execution-history.js";
import type { RecordedState } from "./recorded-state.js";
import { isAnomalyCandidate, maskedPreviewOf } from "./reflection-preview.js";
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
 * checkpoint, its step and its calls were taken off the error (`withCarried`, #899) for the run's record and for this.
 */
const workOf = (
  values: RecordedState,
  { failedVisit, lostUsage = [] }: HistoryEnd,
): { readonly steps: readonly ReflectedStep[]; readonly spend: CostReport } => ({
  steps: [...values.stepRecords, ...(failedVisit?.steps ?? [])].map(reflectedStepOf),
  spend: CostReport.fromUsage(joinedSpend(values.usage, lostUsage)),
});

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
    const { pauses, intervals, stored } = await treePausesOf(deps.pause, state, launched);
    return {
      pauses,
      pauseMoments: pauseMomentsOf(stored, run.endedAt),
      durationMs: wallMs - pauseWaitOf(intervals, window),
    };
  } catch {
    // the run still counts; never the error's text (a connection string is not a log line)
    const text = `the pauses of execution ${state.runId} could not be read: its rollup counts none`;
    const { tenantId, runId: executionId } = state;
    deps.log.warn("reflection.failed", text, { executionId, tenantId });
    return {};
  }
}

/** Which experiment's shadow the run is, if it is one: a live run's arm is read by the recorder. */
const shadowFactsOf = (
  shadow: ShadowRun | undefined,
): Pick<EndedRunFacts, "isShadowDryRun" | "experimentId" | "variantId"> =>
  shadow === undefined
    ? { isShadowDryRun: false }
    : { isShadowDryRun: true, experimentId: shadow.experimentId, variantId: shadow.variantId };

/** The code of the only budget a shadow has, its variant's `maxSpendUsd` (`open-budgets.ts`). */
const SPEND_CAP_CODE = "limit.budget";

/** Whether the shadow that ended is a comparison with control: one that met its variant's spend cap or was stopped is none. */
function isCompared(shadow: ShadowRun, { status, steps, error }: EndedRunFacts): boolean {
  if ([error, ...steps.map((step) => step.error)].some((one) => one?.code === SPEND_CAP_CODE))
    notComparedAs(shadow, "spend_cap");
  if (status === ExecutionHistoryStatus.Cancelled || status === ExecutionHistoryStatus.Stopped)
    notComparedAs(shadow, "stopped");
  return outcomeOf(shadow) === undefined;
}

/** Hands the recorder a shadow that is no comparison with control (#1665): counted for its variant by the reason alone. */
export function reflectNotCompared(
  deps: Pick<AppDeps, "expectations" | "reflection">,
  row: QueuedRootExecution,
  reason: NotComparedReason,
  now: Date,
): void {
  const { tenantId, executionId, threadId, workflow, experimentId, variantId } = row;
  const identity = identityOf(deps);
  deps.reflection?.recordEnded({
    ...{ tenantId, executionId, threadId, workflow, experimentId, variantId },
    ...{ ...identity, profile: row.targetProfile ?? identity.profile },
    ...{ isShadowDryRun: true, isOwnerUnknown: true, notCompared: reason },
    ...{ status: ExecutionHistoryStatus.Stopped, startedAt: now, endedAt: now },
    ...{ durationMs: undefined, steps: [], path: [], spend: CostReport.fromUsage([]) },
  });
}

const keepsEndedPreview = (
  run: EndedRunFacts,
  settings: ReflectionSettings,
  isResting: boolean,
): boolean =>
  !isResting &&
  settings.anomalyReservoirPerBucket > 0 &&
  isPreviewWithinHistory(run.workflow, run.endedAt, run.endedAt, settings);

/**
 * Hands the reflection recorder (#1664) the facts of a root that ended or rests at a pause: its checkpoint's steps and spend,
 * those of the visit that ended it, the instance's build and profile. A no-op when the instance does not record, and for a dry run
 * (#1620) — but a shadow (#1665): its counters are kept apart from the live runs' and it leaves no sample, and one that is
 * no comparison is counted by whoever ran it (`reflectNotCompared`). Nothing here waits for a store: the thread's owner and the tree's pauses are read by the recorder, in the background.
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
  const shadow = currentShadowRun();
  if (reflection === undefined || (currentDryRunScope() !== undefined && shadow === undefined))
    return;
  const startedAt = values.startedAt === "" ? now : new Date(values.startedAt);
  const run: EndedRunFacts = {
    tenantId: state.tenantId,
    executionId: state.runId,
    threadId: state.threadId,
    workflow: executionEventAt(state, deps).workflow.name,
    ...identityOf(deps),
    ...shadowFactsOf(shadow),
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
  if (shadow !== undefined) {
    // its thread and its pauses are its dry run's own: none is in a store the recorder reads
    const durationMs = now.getTime() - startedAt.getTime();
    if (end.status !== ExecutionHistoryStatus.Paused && !isCompared(shadow, run)) return;
    reflection.recordEnded({ ...run, durationMs, isOwnerUnknown: true });
    return;
  }
  const isResting = end.status === ExecutionHistoryStatus.Paused;
  const launched = launchNodesOf(values.children);
  const keepPreview = keepsEndedPreview(run, reflection.settings, isResting);
  reflection.recordEnded(run, () =>
    lateEndedFactsOf(deps, state, run, values, end, { thread, launched, isResting, keepPreview }),
  );
}

/** Reads the run's owner, pauses and optional masked preview in the background. */
async function lateEndedFactsOf(
  deps: AppDeps,
  state: TreeState,
  run: EndedRunFacts,
  values: RecordedState,
  end: HistoryEnd,
  plan: {
    readonly thread: {
      readonly workflow: string;
      readonly tenantId: string;
      readonly threadId: string;
    };
    readonly launched: ReadonlyMap<string, string>;
    readonly isResting: boolean;
    readonly keepPreview: boolean;
  },
): Promise<LateRunFacts> {
  const owner = await ownerFactsOf(deps, plan.thread);
  const pauses = plan.isResting ? {} : await pauseFactsOf(deps, state, run, plan.launched);
  const keep =
    deps.executionHistory !== undefined &&
    plan.keepPreview &&
    owner.isOwnerUnknown !== true &&
    isAnomalyCandidate(run, pauses.pauses);
  const maskedPreviewPayload = keep ? await maskedPreviewOf(deps, state, values, end) : null;
  return { ...owner, ...pauses, maskedPreviewPayload };
}
