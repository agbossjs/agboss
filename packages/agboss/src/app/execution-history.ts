import { historyInputOf } from "../pii/final-output-mask.js";
import { errorRecordOf } from "../core/error-record.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { heldValuesHidden, recordPartOf } from "./history-flow-part.js";
import { rememberQuoted, shownEntriesOf, shownErrorOf } from "../pii/known-records.js";
import { nodeRecordIn } from "../flow/runtime/workflow-keys.js";
import { bareRecordOf, ComponentKind } from "../flow/runtime/records.js";
import { finishPartOf } from "./history-finish.js";
import { maskedRecordOf } from "./history-masked.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history.repository.js";
import { graphProofOf } from "../run/graph-proof.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AppDeps } from "./app-deps.js";
import type { ExecutionHistoryKeeper } from "./app-deps-parts.js";
import { earlierRowEnded } from "./history-sources.js";

import { historyRestOf, withCarried, withFailedVisit, type HistoryEnd } from "./history-end.js";

export { historyEndOf, historyRestOf, type HistoryEnd } from "./history-end.js";
export { historyKeeperOf, type ExecutionHistoryKeeper } from "./app-deps-parts.js";
export { EMPTY_STATE, type RecordedState } from "./recorded-state.js";
import { EMPTY_STATE, type RecordedState } from "./recorded-state.js";
import { endedOf, reflected } from "./ended-run-observers.js";
import { executionEventAt } from "./run-events.js";
import { keptValuesOf } from "./checkpoint-readable.js";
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

/** The root's last checkpoint state, every channel a record reads present. */
export async function checkpointStateOf(deps: AppDeps, state: TreeState): Promise<RecordedState> {
  const snapshot = await readingGraphOf(deps).getState(runConfig(state.runId, state.tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state
  return { ...EMPTY_STATE, ...(snapshot.values as Partial<ExecutionStateType>) };
}

/** What a record is made with, whether or not it is kept. */
export type ExecutionRecordSources = Omit<ExecutionHistoryKeeper, "repository">;

/** Who and what the execution is: its ids, application and workflow. */
const identityOf = (deps: AppDeps, keeper: ExecutionRecordSources, state: TreeState) => ({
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

/** The visit that ended the tree, by its name: what is left of it once the record's steps are compacted (#1664). */
function failedStepOf({ failedVisit }: HistoryEnd): Pick<ExecutionHistoryRecord, "failedStep"> {
  const failed = failedVisit?.steps.at(-1)?.step;
  if (failed === undefined) return {};
  return { failedStep: { nodeId: failed.nodeId, visitNumber: failed.visitNumber } };
}

/** The record of the tree as its checkpoint holds it, unmasked. */
export function historyRecordOf(
  deps: AppDeps,
  keeper: ExecutionRecordSources,
  state: TreeState,
  kept: RecordedState,
  end: HistoryEnd,
): ExecutionHistoryRecord {
  // the failed visit's calls too (#899): the values they hold are hidden as the state's are (#1763)
  const values = withFailedVisit(kept, end.failedVisit);
  const hide = heldValuesHidden(deps, values, end.error, state.contexts);
  const finish = finishPartOf(deps, values, state.tenantId);
  const record: ExecutionHistoryRecord = {
    ...recordPartOf(deps, values, end, state.tenantId, hide),
    ...(end.compensations === undefined
      ? {}
      : { compensations: shownEntriesOf(end.compensations, hide) }),
    ...identityOf(deps, keeper, state),
    status: end.status,
    ...timesOf(values, end.status, keeper.clock.now().toISOString()),
    start: nodeRecordIn(deps, values.start),
    // a JSON store drops an `undefined` (a root that ended before its first checkpoint): `null`, as the header's (#1666)
    input: hide(historyInputOf(deps, values.start, values.startInput, state.tenantId)) ?? null,
    ...finish,
    ...("output" in finish ? { output: hide(finish.output) } : {}),
    contexts: { tenant: values.contexts.tenant, execution: values.contexts.execution },
    ...(end.error === undefined ? {} : { error: shownErrorOf(errorRecordOf(end.error), hide) }),
    ...failedStepOf(end),
    // the store keeps what people said and what was marked (#1030): a save never carries it
    feedback: [],
    anomalies: [],
  };
  rememberQuoted(end.error, hide);
  // its calls that left the system are added to it later (`maskedRecordOf`)
  rememberQuoted(record, hide);
  return record;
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
    ...recordPartOf(
      deps,
      EMPTY_STATE,
      historyRestOf(ExecutionStatus.Paused),
      state.tenantId,
      (value) => value,
    ),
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

/** Says that the history was not written; the execution goes on. */
function warnFailed(deps: AppDeps, state: TreeState, what: string, error: unknown): void {
  const text = `the history of execution ${state.runId} could not be ${what}: ${String(error)}`;
  deps.log.warn("execution-history.failed", text, {
    executionId: state.runId,
    tenantId: state.tenantId,
  });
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
    warnFailed(deps, state, "started", error);
  }
}

/** What a tree's checkpoint gave: its values, and whether a key was missing. */
type KeptValues = Awaited<ReturnType<typeof keptValuesOf>>;

/** What a later fork of this execution reads (#1621): what its nodes were and, for a fork itself, what it was made from. */
async function forkPartOf(
  deps: AppDeps,
  { tenantId, runId }: TreeState,
  { forkEntry }: RecordedState,
): Promise<Pick<ExecutionHistoryRecord, "graph" | "replayOf">> {
  const graph = graphProofOf(deps);
  if (forkEntry === "") return { graph };
  const turn = await deps.turns.findByTenantIdAndRunId(tenantId, runId);
  return turn?.replayOf == null ? { graph } : { graph, replayOf: turn.replayOf };
}

/** Saves the tree's record as it stands now, when the application keeps its history; an ended one also joins the window (#1550) and the rollups (#1664). */
export async function keepExecutionRecord(
  deps: AppDeps,
  state: TreeState,
  ended: HistoryEnd,
): Promise<void> {
  const end = withCarried(ended, state.runId);
  if (deps.earlierHistory !== undefined && end.status !== ExecutionHistoryStatus.Paused)
    await earlierRowEnded(deps.earlierHistory, deps.log, {
      tenantId: state.tenantId,
      executionId: state.runId,
      status: end.status,
    });
  if ((deps.executionHistory ?? deps.expectations ?? deps.reflection) === undefined) return;
  let kept: KeptValues | undefined;
  try {
    // a checkpoint no key opens (#1401) cannot give a record: the header only, flagged (#1458: `app.stop`
    // is the escape hatch when the key is lost for good), so the execution still ends with a record
    kept = await keptValuesOf(deps, state);
    await saveRecord(deps, state, kept, end);
  } catch (error) {
    warnFailed(deps, state, "saved", error);
  }
  // apart from the save: a history that does not answer loses no rollup (#1664). A checkpoint no key opens has no steps to
  // count (#1458): its run is left out of the rollups
  if (kept !== undefined && kept.flag.checkpointUnreadable !== true)
    await reflected(deps, state, kept.values, end);
}

/** The history record of the values read, saved; the ended tree's summary joins the instance's window. */
async function saveRecord(
  deps: AppDeps,
  state: TreeState,
  { values, flag }: KeptValues,
  end: HistoryEnd,
): Promise<void> {
  const keeper = deps.executionHistory;
  const ended = await endedOf(deps, state, { values, flag, end, keeper });
  if (keeper !== undefined) {
    const record = { ...historyRecordOf(deps, keeper, state, values, end), ...flag };
    const masked = await maskedRecordOf(deps, keeper, record);
    // the summary is numbers and the instance's build, the rest digests and an id: set after the mask, which reads text
    await keeper.repository.save({
      ...masked,
      ...(ended && { treeSummary: ended.summary }),
      ...(await forkPartOf(deps, state, values)),
    });
  }
  await ended?.observe(keeper?.repository);
}
