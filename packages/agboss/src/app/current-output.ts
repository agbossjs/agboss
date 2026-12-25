import { orReleased } from "./lease-guard.js";
import { compensationRecordsOf } from "../flow/compensation.js";
import { CostReport } from "../finops/usage.js";
import { nodeRecordIn } from "../flow/runtime/workflow-keys.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { PauseStatus } from "../infrastructure/paused-execution.repository.js";
import type { AgentExecutionOutput } from "../run/types.js";
import { NotPausedError } from "../run/resume-agent.js";
import { endedResultOf } from "./ended-output.js";
import { pauseClosed } from "./pause-closed.js";
import { endOfRecord } from "./tree-end-pauses.js";
import { forgetTree, type TreeEndParts } from "./tree-ends.js";
import { runConfig } from "../run/paused.js";
import { livePauseOf, waitingPauseOf } from "../run/waiting-pauses.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AgentExecutionDeps } from "../run/types.js";
import type { PausedRunBook } from "./paused-runs.js";
import type { ThreadKey } from "./live-runs.js";
import { runResultOf, withPauseAnswers } from "./result.js";
import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { hasGraphEnded } from "../run/graph-end.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import type { TreeState } from "./tree-move-types.js";

/**
 * The stored run with only the pauses still pending now (another call may have answered some),
 * each as its record says — its kind, step and ask (#801: a run stored before 0.1.1 lists `agent`).
 */
export async function stillPending(
  deps: Pick<AgentExecutionDeps<string>, "pause">,
  run: AgentExecutionOutput,
): Promise<AgentExecutionOutput> {
  const records =
    (await deps.pause?.pauses.findAllByTenantIdAndRootExecutionId(run.tenantId, run.runId)) ?? [];
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  const pending = run.pending.flatMap((listed) => {
    // a reassigned approval (#946) is listed under its first pause: it waits at its replacement
    const record = livePauseOf(byId, listed.pauseId);
    return record?.status === PauseStatus.Pending ? [waitingPauseOf(record)] : [];
  });
  return { ...run, pending };
}

/** What a finished execution's state lists: its launches, children and handled failures. */
const recordsOf = (state: Partial<ExecutionStateType>) => ({
  launches: state.launches ?? [],
  children: withChildPauses(state.children ?? [], []),
  handledErrors: state.handledErrors ?? [],
  compensations: compensationRecordsOf(state.compensations),
  toolCalls: state.toolCalls ?? [],
  retrievals: state.retrievals ?? [],
});

/**
 * Where a tree is now, for a resume whose decision another holder took (#267, Q58): paused again
 * (the stored run, with the pauses still pending), or finished (its last checkpoint) — read from the
 * shared stores, so it holds whichever instance moved the tree. A tree dropped by a cancel
 * meanwhile → `NotPausedError`.
 */
export async function currentOutputOf(
  deps: AgentExecutionDeps<string>,
  paused: PausedRunBook,
  tree: ThreadKey & { readonly runId: string },
): Promise<ExecutionOutput> {
  const stored = await paused.find(tree, { runId: tree.runId });
  if (stored?.run.runId === tree.runId)
    return withPauseAnswers(
      runResultOf(await stillPending(deps, stored.run), false, (name) => nodeRecordIn(deps, name)),
      deps,
    );
  const snapshot = await readingGraphOf(deps).getState(runConfig(tree.runId, tree.tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state
  const state = snapshot.values as Partial<ExecutionStateType>;
  if (!hasGraphEnded(snapshot) || state.finish === undefined || state.finish === "") {
    const ended = await endedOutputOf(deps, tree);
    if (ended !== undefined) return ended;
    throw new NotPausedError({ message: `Thread "${tree.threadId}" has no paused run` });
  }
  return withPauseAnswers(
    {
      status: ExecutionStatus.Finished,
      threadId: tree.threadId,
      tenantId: tree.tenantId,
      executionId: tree.runId,
      path: state.path ?? [],
      spend: CostReport.fromUsage(state.usage ?? []),
      ...recordsOf(state),
      pending: [],
      finish: nodeRecordIn(deps, state.finish),
      output: state.output,
    },
    deps,
  );
}

/**
 * A tree that ended and forgot its checkpoints (`forgetTree`, #1321d): its answered root record
 * keeps the finish, the masked output and the spend — a late resume reads them from there.
 */
async function endedOutputOf(
  deps: AgentExecutionDeps<string>,
  tree: ThreadKey & { readonly runId: string },
): Promise<ExecutionOutput | undefined> {
  const record = await deps.turns.findByTenantIdAndRunId(tree.tenantId, tree.runId);
  if (record?.threadId !== tree.threadId) return undefined;
  const ended = endedResultOf(deps.graph, record);
  if (ended === undefined) return undefined;
  return withPauseAnswers(
    {
      status: ExecutionStatus.Finished,
      threadId: tree.threadId,
      tenantId: tree.tenantId,
      executionId: tree.runId,
      path: record.route,
      spend: ended.spend,
      ...recordsOf({}),
      pending: [],
      finish: nodeRecordIn(deps, ended.finish),
      output: ended.output,
    },
    deps,
  );
}

/** The statuses of a root record that ended without a finish (text: a record's status may be compared with them). */
const ENDED_WITHOUT_FINISH: readonly string[] = [
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Guarded,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Cancelled,
];

/**
 * Whether `record`, the tree's root on its thread, ended without a finish: final, no pass moves the tree
 * again and a resume that comes to it is refused (`refusedIfFailed`), whatever marks outlived the end.
 */
export const isEndedWithoutFinish = (
  record: { readonly threadId: string; readonly status: string } | undefined,
  state: Pick<TreeState, "threadId">,
): boolean => record?.threadId === state.threadId && ENDED_WITHOUT_FINISH.includes(record.status);

/** What a resume holds once it took the tree's lease: the lease, and the pause it answered. */
export interface ResumeTake {
  readonly lease: Pick<HeldExecutionLease, "release">;
  readonly pauseId: string;
}

/**
 * A resume's take of a tree whose root's record ended without a finish — failed, guarded, stopped
 * or cancelled — is refused (#901): final, no pass moves the tree again, though the answer the resume
 * recorded may still be `Resolved` (a drain took it and its pass stopped on a cancel) — the lease
 * held, so it first finishes the tree's end (`forgetTree`, idempotent: the answer no step took
 * closed not taken, its paused run removed), gives the lease back and refuses with
 * `PauseError.Closed` and the reason the pause closed with.
 */
export async function refusedIfFailed(
  parts: TreeEndParts,
  state: TreeState,
  take: ResumeTake,
): Promise<void> {
  await orReleased(take.lease, () => refusedAtEnd(parts, state, take));
}

async function refusedAtEnd(
  parts: TreeEndParts,
  state: TreeState,
  take: ResumeTake,
): Promise<void> {
  const { deps } = parts;
  // the root's record by its id on its thread (`rootRecordOf`, whose module loads with an end)
  const record = await deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
  if (record === undefined || deps.pause === undefined) return;
  if (!isEndedWithoutFinish(record, state)) return;
  await forgetTree(parts, state, endOfRecord(record));
  const pause = { tenantId: state.tenantId, pauseId: take.pauseId };
  throw await pauseClosed(deps.pause.pauses, pause, parts.clock.now());
}
