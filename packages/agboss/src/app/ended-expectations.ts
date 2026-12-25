import { joinedSpend } from "../finops/pass-spend.js";
import { CostReport } from "../finops/usage.js";
import type { ExpectationSample } from "../describe/expected-bounds.js";
import { percentilesOf } from "../eval/percentile.js";
import type { ExpectationRecorder } from "../application/expectation-reservoir.js";
import {
  ExecutionHistoryStatus,
  type ExecutionTreeSummary,
} from "../infrastructure/execution-history-types.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  SOFT_LIMIT_ANOMALY_CODE,
  softLimitBreachesOf,
  type RollingBaseline,
  type SoftLimitBreach,
  type SoftLimitOptions,
} from "../application/soft-limits.js";
import { currentShadowRun } from "../experiments/shadow-run.js";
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
  const spend = CostReport.fromUsage(joinedSpend(figures.values.usage, figures.lostUsage ?? []));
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

/** The window a run is held to: the finished runs of its start, of its own build and profile, as they stood before it. */
function windowBefore(
  held: readonly ExpectationSample[],
  sample: ExpectationSample,
): RollingBaseline {
  const same = held.filter(
    (one) =>
      one.status === ExecutionHistoryStatus.Finished &&
      one.summary.snapshotHash === sample.summary.snapshotHash &&
      one.summary.profile === sample.summary.profile,
  );
  const column = (pick: (summary: ExecutionTreeSummary) => number) =>
    percentilesOf(same.map((one) => pick(one.summary)));
  return {
    sampleCount: same.length,
    activeDurationMs: column((summary) => summary.activeDurationMs),
    outputTokens: column((summary) => summary.outputTokens),
    spendUsd: column((summary) => summary.totalUsd),
  };
}

/** What a finished run went past, with the limits that said so; none when it went past nothing. */
function outlierOf(
  recorder: ExpectationRecorder,
  sample: ExpectationSample,
):
  { readonly breaches: readonly SoftLimitBreach[]; readonly limits: SoftLimitOptions } | undefined {
  const limits = recorder.softLimitsOf(sample.workflow);
  if (limits === undefined || sample.status !== ExecutionHistoryStatus.Finished) return undefined;
  const held = recorder.reservoir.of(sample.workflow, sample.start);
  const breaches = softLimitBreachesOf(sample.summary, limits, windowBefore(held, sample));
  return breaches.length === 0 ? undefined : { breaches, limits };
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
  // a shadow (#1665) is another configuration on a dry run: its figures would move what live executions are held to
  if (recorder === undefined || currentShadowRun() !== undefined) return;
  const { sample } = ended;
  try {
    // the window before this run: its own figures never raise the p99 it is held to
    const outlier = outlierOf(recorder, sample);
    recorder.record(sample);
    if (outlier === undefined) return;
    if (outlier.limits.markAnomaly !== false)
      await ended.history?.markAnomaly(state.tenantId, state.runId, {
        code: SOFT_LIMIT_ANOMALY_CODE,
        markedAt: new Date(sample.endedAtMs).toISOString(),
      });
    for (const breach of outlier.breaches) {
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
  // a fork ran only a part of its path (#1621): its figures are kept, and say nothing of a whole run
  if (values.forkEntry !== "") return { summary, observe: () => Promise.resolve() };
  const sample = endedSampleOf(deps, state, { values, status: end.status, summary, endedAt });
  return { summary, observe: (history) => observeEnded(deps, state, { sample, history }) };
}
