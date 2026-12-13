import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { storedInputOf } from "../pii/final-output-mask.js";
import { maskedTreeRecordOf, treeMasksFor } from "./record-masks.js";
import { ExecutionStoppedError } from "../app/lease-stopped.js";
import { shownCallOf } from "../infrastructure/fenced-effect-key.js";
import { currentAuditEventOf } from "../infrastructure/execution-audit-log.repository.js";
import { errorRecordOf } from "../core/error-record.js";
import { CostReport, type UsageRecord } from "../finops/usage.js";
import { compensationRecordsOf, type CompensationRecord } from "../flow/compensation.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { nodeRecordIn } from "../flow/runtime/workflow-keys.js";
import { bareRecordOf, ComponentKind } from "../flow/runtime/records.js";
import { finishPartOf } from "./history-finish.js";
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
import { endedSampleOf, endedSummaryOf, isEndedStatus, observeEnded } from "./ended-expectations.js";
import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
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
  /** Calls the checkpoint does not hold: a lost run's of unknown cost, ended without a pass (#860). */
  readonly lostUsage?: readonly UsageRecord[];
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
export const historyEndOf = (
  error: unknown,
  compensations?: readonly CompensationRecord[],
  lostUsage: readonly UsageRecord[] = [],
): HistoryEnd => ({
  status:
    error instanceof ExecutionStoppedError
      ? ExecutionHistoryStatus.Stopped
      : isExecutionCancelled(error)
        ? ExecutionHistoryStatus.Cancelled
        : ExecutionHistoryStatus.Failed,
  error,
  ...(compensations === undefined ? {} : { compensations }),
  ...(lostUsage.length === 0 ? {} : { lostUsage }),
});

/** The root's last checkpoint state, every channel a record reads present. */
export async function checkpointStateOf(deps: AppDeps, state: TreeState): Promise<RecordedState> {
  const snapshot = await readingGraphOf(deps).getState(runConfig(state.runId, state.tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state
  return { ...EMPTY_STATE, ...(snapshot.values as Partial<ExecutionStateType>) };
}

/** Where a trusted mesh request came from (#398 PR 2): the claims its root kept. */
const originOf = (trusted: TrustedMesh | undefined) =>
  trusted === undefined ? {} : { origin: trusted.origin };

/** What the flow kept, as `{ includeRecord: true }` gives it, and where a trusted mesh request came from. */
const recordPartOf = (values: RecordedState, end: HistoryEnd) => ({
  path: values.path,
  scope: Object.values(values.scope),
  outdatedValues: values.outdatedValues,
  ...(values.lastError === null ? {} : { lastError: values.lastError }),
  spend: CostReport.fromUsage([...values.usage, ...(end.lostUsage ?? [])]),
  children: withChildPauses(values.children, []),
  pauses: [],
  compensations: compensationRecordsOf(values.compensations),
  toolCalls: values.toolCalls,
  retrievals: values.retrievals,
  steps: values.stepRecords,
  ...originOf(values.contexts.mesh?.trusted),
});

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
    ...recordPartOf(values, end),
    ...(end.compensations === undefined ? {} : { compensations: end.compensations }),
    ...identityOf(deps, keeper, state),
    status: end.status,
    ...timesOf(values, end.status, keeper.clock.now().toISOString()),
    start: nodeRecordIn(deps, values.start),
    input: storedInputOf(deps, values.start, values.startInput),
    ...finishPartOf(deps, values),
    contexts: { tenant: values.contexts.tenant, execution: values.contexts.execution },
    ...(end.error === undefined ? {} : { error: errorRecordOf(end.error) }),
    // the store keeps what people said and what was marked (#1030): a save never carries it
    feedback: [],
    anomalies: [],
  };
}

/** The tree's record with the pauses its tree resolved, masked like its traces. */
async function maskedRecordOf(
  deps: AppDeps,
  keeper: ExecutionHistoryKeeper,
  record: ExecutionHistoryRecord,
  answers: readonly PauseAnswerRecord[],
): Promise<ExecutionHistoryRecord> {
  const calls = await keeper.outboundCalls?.findAllByTenantIdAndRootExecutionId(
    record.tenantId,
    record.executionId,
  );
  const answered = {
    ...record,
    pauses: answers,
    children: withChildPauses(record.children, answers),
    // its calls that left the system (#505), masked with the record: results and failure texts too
    ...(calls === undefined ? {} : { outboundCalls: calls.map(shownCallOf) }),
  };
  // the mask keeps the shape: every string masked, the contexts' sensitive fields hidden — the
  // root's own by its mask, each child's part by its chain's (#1150)
  const masks = treeMasksFor(deps, record.executionId, record.children);
  const masked = await maskedTreeRecordOf(answered, masks, record.executionId, "traceData");
  // the audit log's rows were masked when they were written (#501)
  const auditLog = await keeper.auditLog?.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    record.tenantId,
    record.executionId,
  );
  // rows written before #825 kept with this version's names
  return auditLog === undefined
    ? masked
    : { ...masked, auditLog: auditLog.map(currentAuditEventOf) };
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
    ...recordPartOf(EMPTY_STATE, historyRestOf(ExecutionStatus.Paused)),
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

/** Saves the tree's record as it stands now, when the application keeps its history. */
export async function keepExecutionRecord(
  deps: AppDeps,
  state: TreeState,
  end: HistoryEnd,
): Promise<void> {
  const keeper = deps.executionHistory;
  // an ended root also joins the instance's window of expected cost and latency (#1550), kept or not
  const isCounted = deps.expectations !== undefined && isEndedStatus(end.status);
  if (keeper === undefined && !isCounted) return;
  try {
    // a checkpoint no key opens (#1401) cannot give a record: the header only, flagged (#1458: `app.stop`
    // is the escape hatch when the key is lost for good), so the execution still ends with a record
    const { values, flag } = await keptValuesOf(deps, state);
    const answers =
      (await (keeper?.answers ?? deps.pause?.answers)?.findPauseAnswersByTenantIdAndRootExecutionId(
        state.tenantId,
        state.runId,
      )) ?? [];
    const ended = await endedOf(deps, state, { values, flag, end, answers, keeper });
    if (keeper !== undefined) {
      const record = { ...historyRecordOf(deps, keeper, state, values, end), ...flag };
      const masked = await maskedRecordOf(deps, keeper, record, answers);
      // its summary is numbers and the instance's build: written after the mask, which reads text
      await keeper.repository.save(
        ended === undefined ? masked : { ...masked, treeSummary: ended.summary },
      );
    }
    if (ended !== undefined) await observeEnded(deps, state, { sample: ended.sample, history: keeper?.repository });
  } catch (error) {
    const text = `the history of execution ${state.runId} could not be saved: ${String(error)}`;
    deps.log.warn("execution-history.failed", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
  }
}

/** The summary and the window's sample of a tree that ended and whose checkpoint was read; none otherwise. */
async function endedOf(
  deps: AppDeps,
  state: TreeState,
  parts: {
    readonly values: RecordedState;
    readonly flag: { readonly checkpointUnreadable?: true };
    readonly end: HistoryEnd;
    readonly answers: readonly PauseAnswerRecord[];
    readonly keeper: ExecutionHistoryKeeper | undefined;
  },
) {
  const { values, end, keeper } = parts;
  if (!isEndedStatus(end.status) || parts.flag.checkpointUnreadable === true) return undefined;
  const clock = keeper?.clock ?? deps.businessClock ?? deps.clock;
  if (clock === undefined) return undefined;
  const endedAt = clock.now().toISOString();
  const summary = endedSummaryOf(deps, {
    values,
    lostUsage: end.lostUsage,
    startedAt: values.startedAt === "" ? endedAt : values.startedAt,
    endedAt,
    pauses: parts.answers,
  });
  if (summary === undefined) return undefined;
  return { summary, sample: endedSampleOf(deps, state, { values, status: end.status, summary, endedAt }) };
}
