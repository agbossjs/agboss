import { ExecutionError } from "../core/error-families/run-errors.js";
import { keyTextRuleOf } from "../core/errors.js";
import { definedOf } from "../infrastructure/clock.js";
import { checkedCallerId, treeRead } from "../flow/context/context-values.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { runConfig } from "../run/paused.js";
import { NotPausedError } from "../run/resume-agent.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { Turn } from "../turns/index.js";
import { writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import { cancelledPaused } from "./cancel-paused.js";
import { InterruptSettlement, settled } from "./cancel-remote.js";
import { withdrawnRoot, type QueuedInterruptParts } from "./cancel-queued.js";
import { endedResultOf } from "./ended-output.js";
import { storedOutputOf } from "../pii/final-output-mask.js";
import { currentOutputOf } from "./current-output.js";
import { rootRecordOf } from "./ended-tree.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type DurableExecutionState,
  type ExecutionCancelRequest,
  type ExecutionTreeOfThread,
} from "./execution-control.js";
import type { LiveRuns } from "./live-runs.js";
import type { TreeState } from "./tree-move-types.js";
import { ExecutionStatus } from "./types.js";

/**
 * One execution tree of a workflow's app by its root execution id (#807, A2A design §4.1.5 and
 * §4.1.3 step 7, loaded on first use): where its durable records say it is, and a cancel of it alone.
 */

/** What reading and cancelling one tree needs from its workflow's app. */
export interface ExecutionTreeParts extends CancelParts, Pick<QueuedInterruptParts, "rootQueue"> {
  readonly live: LiveRuns;
}

const stateOf = (parts: CancelParts, tree: ExecutionTreeOfThread): TreeState => ({
  runId: tree.rootExecutionId,
  threadId: tree.threadId,
  tenantId: tree.tenantId,
  startedVersion: parts.deps.config.version,
});

/** A tree's key, checked as a key's text (tenant, root execution and thread), never echoed. */
async function checkedTree<T>(tree: ExecutionTreeOfThread, read: () => Promise<T>): Promise<T> {
  return treeRead(tree, () => {
    const rule = keyTextRuleOf(tree.threadId);
    if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
    return read();
  });
}

/** Whether the tree's own checkpoint thread (its root execution id) has a checkpoint. */
async function hasCheckpoint(
  parts: CancelParts,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<boolean> {
  const snapshot = await readingGraphOf(parts.deps).getState(
    runConfig(tree.rootExecutionId, tree.tenantId),
  );
  return snapshot.createdAt !== undefined;
}

/** What a tree's own record says when it runs or ended without a finish; `undefined` for any other record. */
function recordStateOf(
  parts: CancelParts,
  record: Turn | undefined,
): DurableExecutionState | undefined {
  switch (record?.status) {
    case ExecutionRecordStatus.Running:
      return { status: DurableExecutionStatus.Running };
    case ExecutionRecordStatus.Cancelled:
      return { status: DurableExecutionStatus.Cancelled };
    case ExecutionRecordStatus.Stopped:
      return { status: DurableExecutionStatus.Stopped };
    case ExecutionRecordStatus.Failed:
    case ExecutionRecordStatus.Guarded:
      return { status: DurableExecutionStatus.Failed, reason: record.stopReason };
    case ExecutionRecordStatus.Answered:
      return answeredStateOf(parts, record);
  }
  // any other record (paused, queued, written, none) says nothing of where the tree is
  return undefined;
}

/**
 * A tree whose record says it answered (#1321d, Q11): its checkpoints are gone with the tree's end
 * (`forgetTree`), so the record is all that is left — its finish, its masked output (with its
 * finish DTO's prototype) and its spend, which is its cost; the tokens are not kept.
 */
const answeredStateOf = (parts: CancelParts, record: Turn): DurableExecutionState | undefined => {
  const ended = endedResultOf(parts.deps.graph, record);
  return ended === undefined
    ? undefined
    : {
        status: DurableExecutionStatus.Finished,
        finish: ended.finish,
        output: ended.output,
        spentUsd: ended.spend.totalUsd,
      };
};

/**
 * Its paused run, else its last checkpoint at a finish (a tree whose end is still being recorded —
 * its record not yet `Answered`, its checkpoints not yet forgotten); `undefined` when it is at neither.
 */
async function restStateOf(
  parts: CancelParts,
  state: TreeState,
): Promise<DurableExecutionState | undefined> {
  try {
    const output = await currentOutputOf(parts.deps, parts.paused, state);
    if (output.status === ExecutionStatus.Paused)
      return { status: DurableExecutionStatus.Paused, pending: output.pending };
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    const { name } = definedOf(output.finish, "a finished output names its finish");
    return {
      status: DurableExecutionStatus.Finished,
      finish: name,
      // a stored state's output has its finish DTO's sensitive fields masked (#1301)
      output: storedOutputOf(parts.deps, name, output.output),
      spentUsd: output.spend.totalUsd,
      spentTokens: output.spend.totalTokens,
    };
  } catch (error) {
    if (error instanceof NotPausedError) return undefined;
    throw error;
  }
}

/**
 * Where a tree is from its durable records: its record on its thread (a failure, a stop, a cancel, a run,
 * an answer — the checkpoints of an ended tree are gone, #1321d), else its paused run or a checkpoint
 * still at a finish, else whether any checkpoint shows it began.
 */
export async function executionStateOf(
  parts: CancelParts,
  tree: ExecutionTreeOfThread,
): Promise<DurableExecutionState> {
  return checkedTree(tree, async () => {
    const state = stateOf(parts, tree);
    const record = await rootRecordOf(parts.deps, state);
    const known = recordStateOf(parts, record) ?? (await restStateOf(parts, state));
    if (known !== undefined) return known;
    const isBegun = record !== undefined || (await hasCheckpoint(parts, tree));
    return { status: isBegun ? DurableExecutionStatus.Running : DurableExecutionStatus.NotStarted };
  });
}

/** Ends a tree whose own record says it rests, its request written before; `false`: a run is at work, or moved it meanwhile. */
async function endedParked(parts: CancelParts, tree: ExecutionTreeOfThread): Promise<boolean> {
  const record = await rootRecordOf(parts.deps, stateOf(parts, tree));
  if (record?.status !== ExecutionRecordStatus.Paused) return false;
  return (await settled(parts, record, undefined)) === InterruptSettlement.Ended;
}

/**
 * Cancels one tree (#807): its cancel request (#360) saved in that tree first — so a tree that has
 * not started yet stops before its first step when it does —, then its run here aborted, or its
 * paused run ended here, or its holder elsewhere left to read the request at its next renewal; a
 * tree already over has its request withdrawn. Another run of its thread is never touched.
 */
export async function cancelExecution(
  parts: ExecutionTreeParts,
  request: ExecutionCancelRequest,
): Promise<ExecutionCancelOutcome> {
  return checkedTree(request, async () => {
    checkedCallerId("ExecutionCancelRequest", "ownerId", request.ownerId); // #589
    const { trees, clock, live } = parts;
    const tree = { tenantId: request.tenantId, rootExecutionId: request.rootExecutionId };
    const requestedAt = clock.now().toISOString();
    await writeCancelRequest(parts, tree, {
      requestedAt,
      ownerId: request.ownerId ?? null,
      threadId: request.threadId,
    });
    if (live.abortExecution(tree, request.threadId)) return ExecutionCancelOutcome.Aborted;
    // a root still in the durable queue (#1614) has run nothing: its row is withdrawn and its record ends cancelled here
    if (await withdrawnRoot(parts, tree, { ownerId: request.ownerId }))
      return ExecutionCancelOutcome.Ended;
    const durable = await executionStateOf(parts, request);
    switch (durable.status) {
      case DurableExecutionStatus.Paused: {
        const thread = { tenantId: request.tenantId, threadId: request.threadId };
        // moved on meanwhile (a resume took it): its holder reads the request
        return (await cancelledPaused(parts, thread, request.rootExecutionId))
          ? ExecutionCancelOutcome.Ended
          : ExecutionCancelOutcome.Requested;
      }
      case DurableExecutionStatus.Running:
        // one an operator parked rests with nobody at work and at no pause (#1152): ended here
        return (await endedParked(parts, request))
          ? ExecutionCancelOutcome.Ended
          : ExecutionCancelOutcome.Requested;
      case DurableExecutionStatus.NotStarted:
        return ExecutionCancelOutcome.AwaitingStart;
      default:
        // it ended between the request and now: the request goes with the tree's keys
        await trees.deleteAllInTree(tree);
        return ExecutionCancelOutcome.AlreadyOver;
    }
  });
}
