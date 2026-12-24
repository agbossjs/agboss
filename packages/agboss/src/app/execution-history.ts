import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { historyInputOf } from "../pii/final-output-mask.js";
import { ExecutionStoppedError } from "../app/lease-stopped.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { carriedRecordsOf, type CarriedRecords } from "../flow/runtime/carried-records.js";
import { unrecordedSpendOf } from "../flow/runtime/carried-spend.js";
import { errorRecordOf } from "../core/error-record.js";
import { CostReport, type UsageRecord } from "../finops/usage.js";
import { compensationRecordsOf, type CompensationRecord } from "../flow/compensation.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { maskedOwnRecords } from "../flow/runtime/child-own.js";
import { nodeRecordIn } from "../flow/runtime/workflow-keys.js";
import { bareRecordOf, ComponentKind } from "../flow/runtime/records.js";
import { finishPartOf } from "./history-finish.js";
import { maskedRecordOf } from "./history-masked.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history.repository.js";
import type { TrustedMesh } from "../mesh/inbound-mesh.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AppDeps } from "./app-deps.js";
import type { ExecutionHistoryKeeper } from "./app-deps-parts.js";

export { historyKeeperOf, type ExecutionHistoryKeeper } from "./app-deps-parts.js";
export { EMPTY_STATE, type RecordedState } from "./recorded-state.js";
import { EMPTY_STATE, type RecordedState } from "./recorded-state.js";
import { executionEventAt } from "./run-events.js";
import { keptValuesOf } from "./checkpoint-readable.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { Ended, EndedParts } from "./ended-expectations.js";
import type { TreeState } from "./tree-move-types.js";
import { ExecutionStatus } from "./types.js";

/**
 * The history of root executions (#401 PR 1): when the application keeps it
 * (`retention.executionRecords`), a root's `ExecutionHistoryRecord` is saved each time its tree rests
 * paused and once it ends — finished, failed or cancelled — built from its last checkpoint (any
 * instance can: the start time and contexts are in it), masked like its traces (the application's
 * and the workflow's PII policies, the contexts' `sensitive` fields hidden). A failed save is a
 * warning in the log (`execution-history.failed`), never the execution's failure; work handed over
 * (a lost lease, the app's stop) saves nothing — the next holder does.
 */

/** How the tree stands now: its status, and the error that ended it. */
export interface HistoryEnd {
  readonly status: ExecutionHistoryStatus;
  readonly error?: unknown;
  /**
   * The undo actions that ran, when they are not all in the checkpoint: a tree whose undo a
   * takeover finished without a pass (#340 PR 4) — what its `onExecutionError` lists (#484).
   */
  readonly compensations?: readonly CompensationRecord[];
  /**
   * Calls the checkpoint does not hold: a lost run's of unknown cost, ended without a pass (#860), and
   * those of the step whose failure ended the tree (#899).
   */
  readonly lostUsage?: readonly UsageRecord[];
  /** The records of that step, its own included: no state holds them either. */
  readonly failedVisit?: CarriedRecords;
}

/** The history status of each way a pass of a tree returns. */
const HISTORY_STATUS: Readonly<Record<ExecutionStatus, ExecutionHistoryStatus>> = {
  [ExecutionStatus.Finished]: ExecutionHistoryStatus.Finished,
  [ExecutionStatus.Paused]: ExecutionHistoryStatus.Paused,
  [ExecutionStatus.Stopped]: ExecutionHistoryStatus.Stopped,
  [ExecutionStatus.Cancelled]: ExecutionHistoryStatus.Cancelled,
};

/**
 * How a tree whose pass returned stands: finished, resting paused, stopped or cancelled — the last
 * two ended, never kept as `Paused` with no end (#1341).
 */
export const historyRestOf = (status: ExecutionStatus): HistoryEnd => ({
  status: HISTORY_STATUS[status],
});

/**
 * How an error ended a tree: a cancel, or a failure — with what its undo ran, when one ran (#635:
 * a root's own undo closes its entries outside the checkpoint, so they are not in the state).
 */
export function historyEndOf(
  error: unknown,
  compensations?: readonly CompensationRecord[],
  lost: readonly UsageRecord[] = [],
): HistoryEnd {
  // an undo that failed ends the tree with its own error: the step's failure is its cause
  const failure = error instanceof ExecutionError.CompensationFailed ? error.cause : error;
  const lostUsage = [...lost, ...unrecordedSpendOf(failure)];
  return {
    status:
      error instanceof ExecutionStoppedError
        ? ExecutionHistoryStatus.Stopped
        : isExecutionCancelled(error)
          ? ExecutionHistoryStatus.Cancelled
          : ExecutionHistoryStatus.Failed,
    error,
    failedVisit: carriedRecordsOf(failure),
    ...(compensations === undefined ? {} : { compensations }),
    ...(lostUsage.length === 0 ? {} : { lostUsage }),
  };
}

/** The root's last checkpoint state, every channel a record reads present. */
export async function checkpointStateOf(deps: AppDeps, state: TreeState): Promise<RecordedState> {
  const snapshot = await readingGraphOf(deps).getState(runConfig(state.runId, state.tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state
  return { ...EMPTY_STATE, ...(snapshot.values as Partial<ExecutionStateType>) };
}

/** Where a trusted mesh request came from (#398 PR 2): the claims its root kept. */
const originOf = (trusted: TrustedMesh | undefined) =>
  trusted === undefined ? {} : { origin: trusted.origin };

/** The kept state with the records of the step that failed after its last checkpoint. */
const withFailedVisit = (
  values: RecordedState,
  failed: CarriedRecords | undefined,
): RecordedState =>
  failed === undefined
    ? values
    : {
        ...values,
        toolCalls: [...values.toolCalls, ...failed.toolCalls],
        retrievals: [...values.retrievals, ...failed.retrievals],
        actionCalls: [...values.actionCalls, ...failed.actionCalls],
        a2aCalls: [...values.a2aCalls, ...failed.a2aCalls],
        stepRecords: [...values.stepRecords, ...failed.steps],
      };

/** What the flow kept, as `{ includeRecord: true }` gives it, and where a trusted mesh request came from. */
const recordPartOf = (deps: AppDeps, state: RecordedState, end: HistoryEnd, tenantId: string) => {
  const values = withFailedVisit(state, end.failedVisit);
  return {
    path: values.path,
    // the same mask a child's ended record keeps its own data by (#1586): its DTOs' `sensitive` fields never reach the store
    ...maskedOwnRecords(
      deps,
      {
        scope: Object.values(values.scope),
        outdatedValues: values.outdatedValues,
        actionCalls: values.actionCalls,
        a2aCalls: values.a2aCalls,
      },
      tenantId,
    ),
    ...(values.lastError === null ? {} : { lastError: values.lastError }),
    spend: CostReport.fromUsage([...values.usage, ...(end.lostUsage ?? [])]),
    children: withChildPauses(values.children, []),
    pauses: [],
    compensations: compensationRecordsOf(values.compensations),
    toolCalls: values.toolCalls,
    retrievals: values.retrievals,
    ...(Object.keys(values.fileTranscripts).length === 0
      ? {}
      : { fileTranscripts: values.fileTranscripts }),
    steps: values.stepRecords,
    ...originOf(values.contexts.mesh?.trusted),
  };
};

/** Who and what the execution is: its ids, application and workflow. */
const identityOf = (deps: AppDeps, keeper: ExecutionHistoryKeeper, state: TreeState) => ({
  executionId: state.runId,
  rootExecutionId: state.runId,
  threadId: state.threadId,
  tenantId: state.tenantId,
  application: {
    name: keeper.application.name,
    version: keeper.application.version,
    instanceId: keeper.application.instanceId,
  },
  workflow: executionEventAt(state, deps).workflow,
});

/** When it started (its checkpoint's start; a tree from before #401: now) and, once ended, ended. */
function timesOf(values: RecordedState, status: ExecutionHistoryStatus, at: string) {
  const startedAt = values.startedAt === "" ? at : values.startedAt;
  return status === ExecutionHistoryStatus.Paused ? { startedAt } : { startedAt, endedAt: at };
}

/** The record of the tree as its checkpoint holds it, unmasked. */
function historyRecordOf(
  deps: AppDeps,
  keeper: ExecutionHistoryKeeper,
  state: TreeState,
  values: RecordedState,
  end: HistoryEnd,
): ExecutionHistoryRecord {
  return {
    ...recordPartOf(deps, values, end, state.tenantId),
    ...(end.compensations === undefined ? {} : { compensations: end.compensations }),
    ...identityOf(deps, keeper, state),
    status: end.status,
    ...timesOf(values, end.status, keeper.clock.now().toISOString()),
    start: nodeRecordIn(deps, values.start),
    // a JSON store drops an `undefined` (a root that ended before its first checkpoint): `null`, as the header's (#1666)
    input: historyInputOf(deps, values.start, values.startInput, state.tenantId) ?? null,
    ...finishPartOf(deps, values, state.tenantId),
    contexts: { tenant: values.contexts.tenant, execution: values.contexts.execution },
    ...(end.error === undefined ? {} : { error: errorRecordOf(end.error) }),
    // the store keeps what people said and what was marked (#1030): a save never carries it
    feedback: [],
    anomalies: [],
  };
}

/**
 * The header row of a root that starts (#1030): `Running`, its identity and the time it started,
 * and nothing it has not yet done — no input, no step, no pause. Whoever gives feedback while it
 * runs finds the execution, and its workflow, here.
 */
function headerOf(
  deps: AppDeps,
  keeper: ExecutionHistoryKeeper,
  state: TreeState,
): ExecutionHistoryRecord {
  return {
    ...recordPartOf(deps, EMPTY_STATE, historyRestOf(ExecutionStatus.Paused), state.tenantId),
    ...identityOf(deps, keeper, state),
    status: ExecutionHistoryStatus.Running,
    startedAt: keeper.clock.now().toISOString(),
    start: bareRecordOf(deps.config.name, ComponentKind.Workflow),
    // no input: a header says nothing of what was asked (a stored `undefined` would not read back)
    input: null,
    contexts: { tenant: {}, execution: {} },
    feedback: [],
    anomalies: [],
  };
}

/**
 * Writes the header row of a root before its first step, when the application keeps its history. A
 * failed write is a warning, as a failed save is: the execution runs without its header (its
 * feedback is then refused until its first save).
 */
export async function keepRunningHeader(deps: AppDeps, state: TreeState): Promise<void> {
  const keeper = deps.executionHistory;
  if (keeper === undefined) return;
  try {
    await keeper.repository.save(headerOf(deps, keeper, state));
  } catch (error) {
    const text = `the history of execution ${state.runId} could not be started: ${String(error)}`;
    deps.log.warn("execution-history.failed", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
  }
}

/** Saves the tree's record as it stands now, when the application keeps its history; an ended one also joins the window (#1550). */
export async function keepExecutionRecord(
  deps: AppDeps,
  state: TreeState,
  end: HistoryEnd,
): Promise<void> {
  const keeper = deps.executionHistory;
  if (keeper === undefined && deps.expectations === undefined) return;
  try {
    // a checkpoint no key opens (#1401) cannot give a record: the header only, flagged (#1458: `app.stop`
    // is the escape hatch when the key is lost for good), so the execution still ends with a record
    const { values, flag } = await keptValuesOf(deps, state);
    const ended = await endedOf(deps, state, { values, flag, end, keeper });
    if (keeper !== undefined) {
      const record = { ...historyRecordOf(deps, keeper, state, values, end), ...flag };
      const masked = await maskedRecordOf(deps, keeper, record);
      // the summary is numbers and the instance's build: set after the mask, which reads text
      await keeper.repository.save({ ...masked, ...(ended && { treeSummary: ended.summary }) });
    }
    await ended?.observe(keeper?.repository);
  } catch (error) {
    const text = `the history of execution ${state.runId} could not be saved: ${String(error)}`;
    deps.log.warn("execution-history.failed", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
  }
}

/** The ended tree's summary and what tells the instance of it: the module loads on the first ended execution, never with the root. */
async function endedOf(
  deps: AppDeps,
  state: TreeState,
  parts: EndedParts,
): Promise<Ended | undefined> {
  if (deps.expectations === undefined || parts.end.status === ExecutionHistoryStatus.Paused)
    return undefined;
  return (await lazyLoad(import("./ended-expectations.js"))).endedOf(deps, state, parts);
}
