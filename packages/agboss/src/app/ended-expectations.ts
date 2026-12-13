import { CostReport } from "../finops/usage.js";
import { computeStartExpectations, type ExpectationSample } from "../describe/expected-bounds.js";
import {
  ExecutionHistoryStatus,
  type ExecutionTreeSummary,
} from "../infrastructure/execution-history-types.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  SOFT_LIMIT_ANOMALY_CODE,
  softLimitBreachesOf,
  type SoftLimitBreach,
} from "../application/soft-limits.js";
import { executionEventAt } from "./run-events.js";
import { treeSummaryOf, type PauseInterval } from "./tree-summary.js";
import { nodeRecordIn } from "../flow/runtime/workflow-keys.js";
import type { AppDeps } from "./app-deps.js";
import type { ExecutionHistoryKeeper } from "./app-deps-parts.js";
import type { RecordedState } from "./recorded-state.js";
import type { TreeState } from "./tree-move-types.js";
import type { UsageRecord } from "../finops/usage.js";

/**
 * What an ended root execution tells the instance of its own expected cost and latency (#1550): its
 * `ExecutionTreeSummary` — kept in its history record when the application keeps one — joins the
 * instance's rolling window, and the soft limits of its workflow look at it. Nothing here fails the
 * execution or changes what its caller gets: a breach is a mark, a log line, a count and an event.
 */

/** Whether a history status is one of an execution that ended. */
export const isEndedStatus = (status: ExecutionHistoryStatus): boolean =>
  status !== ExecutionHistoryStatus.Paused && status !== ExecutionHistoryStatus.Running;

/** What the summary of an ended tree is read from. */
export interface EndedFigures {
  readonly values: RecordedState;
  readonly lostUsage?: readonly UsageRecord[] | undefined;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly pauses: readonly PauseInterval[];
}

/** The summary of an ended tree, stamped with the instance's build, snapshot and profiles. */
export function endedSummaryOf(
  deps: AppDeps,
  figures: EndedFigures,
): ExecutionTreeSummary | undefined {
  const spend = CostReport.fromUsage([...figures.values.usage, ...(figures.lostUsage ?? [])]);
  return treeSummaryOf({
    spend,
    startedAt: figures.startedAt,
    endedAt: figures.endedAt,
    pauses: figures.pauses,
    identity: deps.expectations?.identity(),
  });
}

/** The sample of an ended tree for the instance's window. */
export function endedSampleOf(
  deps: AppDeps,
  state: TreeState,
  parts: {
    readonly values: RecordedState;
    readonly status: ExecutionHistoryStatus;
    readonly summary: ExecutionTreeSummary;
    readonly endedAt: string;
  },
): ExpectationSample {
  return {
    workflow: executionEventAt(state, deps).workflow.name,
    start: nodeRecordIn(deps, parts.values.start).name,
    status: parts.status,
    endedAtMs: Date.parse(parts.endedAt),
    tenantId: state.tenantId,
    summary: parts.summary,
  };
}

/** The breaches of a finished run against its workflow's soft limits and its start's window as it stood before it. */
function breachesOf(deps: AppDeps, sample: ExpectationSample): readonly SoftLimitBreach[] {
  const recorder = deps.expectations;
  const limits = recorder?.softLimitsOf(sample.workflow);
  if (recorder === undefined || limits === undefined) return [];
  if (sample.status !== ExecutionHistoryStatus.Finished) return [];
  const window = computeStartExpectations(
    recorder.reservoir.of(sample.workflow, sample.start),
    {
      build: "current",
      maxSamples: recorder.reservoir.capacity,
      ...(sample.summary.profile === undefined ? {} : { profile: sample.summary.profile }),
    },
    {
      source: "execution-history",
      nowMs: sample.endedAtMs,
      snapshotHash: sample.summary.snapshotHash,
    },
  )[0];
  return softLimitBreachesOf(sample.summary, limits, window);
}

/** What the soft limits' outliers go to: the history's mark (when it is kept), the log, the count and the observers. */
export async function observeEnded(
  deps: AppDeps,
  state: TreeState,
  ended: {
    readonly sample: ExpectationSample;
    readonly history: ExecutionHistoryRepository | undefined;
  },
): Promise<void> {
  const recorder = deps.expectations;
  if (recorder === undefined) return;
  const { sample } = ended;
  try {
    // the window before this run: its own figures never raise the p99 it is held to
    const breaches = breachesOf(deps, sample);
    recorder.record(sample);
    if (breaches.length === 0) return;
    const limits = recorder.softLimitsOf(sample.workflow);
    if (limits?.markAnomaly !== false)
      await ended.history?.markAnomaly(state.tenantId, state.runId, {
        code: SOFT_LIMIT_ANOMALY_CODE,
        markedAt: new Date(sample.endedAtMs).toISOString(),
      });
    for (const breach of breaches) {
      const text = `execution ${state.runId} went past a soft limit: ${breach.dimension} ${String(breach.observed)} is above its ${breach.basis} threshold ${String(breach.threshold)}`;
      deps.log.info("execution.soft-limit-exceeded", text, {
        executionId: state.runId,
        tenantId: state.tenantId,
      });
      recorder.parts.onSoftLimit?.({
        workflow: sample.workflow,
        start: sample.start,
        dimension: breach.dimension,
      });
      await deps.observer.onExecutionSoftLimitExceeded({
        ...executionEventAt(state, deps),
        start: sample.start,
        ...breach,
      });
    }
  } catch (error) {
    const text = `the soft limits of execution ${state.runId} could not be checked: ${String(error)}`;
    deps.log.warn("soft-limit.failed", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
  }
}

/** What an ended tree's summary and sample are made of. */
export interface EndedParts {
  readonly values: RecordedState;
  readonly flag: { readonly checkpointUnreadable?: true };
  readonly end: {
    readonly lostUsage?: readonly UsageRecord[] | undefined;
    readonly status: ExecutionHistoryStatus;
  };
  readonly keeper: ExecutionHistoryKeeper | undefined;
}

/** The summary of an ended tree and what tells the instance of it. */
export interface Ended {
  readonly summary: ExecutionTreeSummary;
  /** Joins the instance's window and checks the soft limits; `history` is where an outlier is marked. */
  readonly observe: (history: ExecutionHistoryRepository | undefined) => Promise<void>;
}

/** The pauses its tree asked, from the answers log of the keeper, else of the instance. */
async function pausesOf(
  deps: AppDeps,
  state: TreeState,
  keeper: ExecutionHistoryKeeper | undefined,
): Promise<readonly PauseInterval[]> {
  const log = keeper?.answers ?? deps.pause?.answers;
  return (
    (await log?.findPauseAnswersByTenantIdAndRootExecutionId(state.tenantId, state.runId)) ?? []
  );
}

/**
 * The summary of a tree that ended and whose checkpoint was read; none for one whose checkpoint no key
 * opens (it has no figures to count) or that has no clock.
 */
export async function endedOf(
  deps: AppDeps,
  state: TreeState,
  parts: EndedParts,
): Promise<Ended | undefined> {
  const { values, end, keeper } = parts;
  const clock = keeper?.clock ?? deps.businessClock ?? deps.clock;
  if (!isEndedStatus(end.status) || parts.flag.checkpointUnreadable === true || clock === undefined)
    return undefined;
  const endedAt = clock.now().toISOString();
  const summary = endedSummaryOf(deps, {
    values,
    lostUsage: end.lostUsage,
    startedAt: values.startedAt === "" ? endedAt : values.startedAt,
    endedAt,
    pauses: await pausesOf(deps, state, keeper),
  });
  if (summary === undefined) return undefined;
  const sample = endedSampleOf(deps, state, { values, status: end.status, summary, endedAt });
  return { summary, observe: (history) => observeEnded(deps, state, { sample, history }) };
}
