import { ExecutionError } from "../core/error-families/run-errors.js";
import { keyTextRuleOf } from "../core/errors.js";
import { definedOf } from "../infrastructure/clock.js";
import { checkedCallerId, treeRead } from "../flow/context/context-values.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { isOpenRoot } from "../infrastructure/root-queue-results.js";
import { NotPausedError } from "../run/resume-agent.js";
import type { Turn } from "../turns/index.js";
import { CancelBound, failedUndoThrown } from "./cancel-bound.js";
import { DEFAULT_EXECUTION_ROLE, runsForeground, type ExecutionRole } from "./execution-role.js";
import { endHeld, writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import { treeOf } from "./tree-ends.js";
import { cancelledPaused } from "./cancel-paused.js";
import { withdrawnRoot, type QueuedInterruptParts } from "./cancel-queued.js";
import { endedResultOf } from "./ended-output.js";
import { storedOutputOf } from "../pii/final-output-mask.js";
import { currentOutputOf } from "./current-output.js";
import { rootRecordOf, undoBlockedError } from "./ended-tree.js";
import { unsealErrorOf } from "./hold-reason.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  answeredWithin,
  type DurableExecutionState,
  type ExecutionCancelRequest,
  type ExecutionTreeOfThread,
} from "./execution-control.js";
import type { LiveRuns } from "./live-runs.js";
import type { TreeState } from "./tree-move-types.js";
import { ExecutionStatus } from "./types.js";
import { hasCheckpoint } from "./unbegun-root.js";

/**
 * One execution tree of a workflow's app by its root execution id (#807, A2A design §4.1.5 and
 * §4.1.3 step 7, loaded on first use): where its durable records say it is, and a cancel of it alone.
 */

/** What reading and cancelling one tree needs from its workflow's app. */
export interface ExecutionTreeParts extends CancelParts, Pick<QueuedInterruptParts, "rootQueue"> {
  readonly live: LiveRuns;
  /** The instance's role (#1614): an `Ingress` ends no parked tree, a worker's sweep does. Absent: `All`. */
  readonly role?: ExecutionRole | undefined;
}

const stateOf = (parts: CancelParts, tree: ExecutionTreeOfThread, threadId: string): TreeState => ({
  runId: tree.rootExecutionId,
  threadId,
  tenantId: tree.tenantId,
  startedVersion: parts.deps.config.version,
});

/** A tree's key, checked as a key's text (tenant, root execution and the thread it names), never echoed. */
async function checkedTree<T>(tree: ExecutionTreeOfThread, read: () => Promise<T>): Promise<T> {
  return treeRead(tree, () => {
    const rule = tree.threadId === undefined ? undefined : keyTextRuleOf(tree.threadId);
    if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
    return read();
  });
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

/** Whether the tree's root waits in the durable queue, or was claimed, with no record written yet (#1609). */
async function isQueued(
  { rootQueue }: Pick<ExecutionTreeParts, "rootQueue">,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<boolean> {
  const row = await rootQueue.findByTenantIdAndExecutionId(tree.tenantId, tree.rootExecutionId);
  return row !== undefined && isOpenRoot(row);
}

/** Whether a checkpoint shows that the tree began, or its row in the durable queue that it will. */
const isBegunOrQueued = async (
  parts: ExecutionTreeParts,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<boolean> => (await hasCheckpoint(parts.deps, tree)) || (await isQueued(parts, tree));

/**
 * Where a tree is from its durable records: its record on its thread (a failure, a stop, a cancel, a run,
 * an answer — the checkpoints of an ended tree are gone, #1321d), else its paused run or a checkpoint
 * still at a finish, else whether any checkpoint shows it began, or its row in the durable queue that it will. One with no
 * thread has no record and rests nowhere: only a checkpoint or its row could show it.
 */
export async function executionStateOf(
  parts: ExecutionTreeParts,
  tree: ExecutionTreeOfThread,
): Promise<DurableExecutionState> {
  return checkedTree(tree, async () => {
    const { threadId } = tree;
    if (threadId === undefined) return begunStateOf(await isBegunOrQueued(parts, tree));
    const state = stateOf(parts, tree, threadId);
    const record = await rootRecordOf(parts.deps, state);
    const known = recordStateOf(parts, record) ?? (await restStateOf(parts, state));
    return known ?? begunStateOf(record !== undefined || (await isBegunOrQueued(parts, tree)));
  });
}

const begunStateOf = (isBegun: boolean): DurableExecutionState => ({
  status: isBegun ? DurableExecutionStatus.Running : DurableExecutionStatus.NotStarted,
});

/**
 * Cancels one tree (#807): its cancel request (#360) saved in that tree first — so a tree that has
 * not started yet stops before its first step when it does —, then its run here aborted, or the
 * tree ended here when it rests (paused for an answer, or parked by an operator, #1863), or its
 * holder elsewhere left to read the request at its next renewal; a tree already over has its
 * request withdrawn. Another run of its thread is never touched.
 */
export async function cancelExecution(
  parts: ExecutionTreeParts,
  request: ExecutionCancelRequest,
): Promise<ExecutionCancelOutcome> {
  return checkedTree(request, async () => {
    checkedCallerId("ExecutionCancelRequest", "ownerId", request.ownerId); // #589
    const { clock, live } = parts;
    const { tenantId, rootExecutionId, threadId } = request;
    const tree = { tenantId, rootExecutionId };
    const requestedAt = clock.now().toISOString();
    await writeCancelRequest(parts, tree, {
      requestedAt,
      ownerId: request.ownerId ?? null,
      ...(threadId === undefined ? {} : { threadId }),
    });
    // a tree with no thread has nothing running here: a run is tracked under its thread
    if (threadId !== undefined && live.abortExecution(tree, threadId))
      return ExecutionCancelOutcome.Aborted;
    // a root still in the durable queue (#1614) has run nothing: its row is withdrawn and its record ends cancelled here
    if (await withdrawnRoot(parts, tree, { ownerId: request.ownerId }))
      return ExecutionCancelOutcome.Ended;
    if (threadId === undefined)
      return (await isBegunOrQueued(parts, tree))
        ? ExecutionCancelOutcome.Requested
        : ExecutionCancelOutcome.AwaitingStart;
    return answeredWithin(parts.clock, request, cancelledAtRest(parts, { ...request, threadId }));
  });
}

/**
 * A tree parked by `app.pause` or the framework's hold between two steps (#1341c, #1863: its record rests `paused` with no paused
 * run) ended under its lease, as `app.cancel` ends it: nobody moves it, so its request would wait for the recovery sweep's next
 * look. `Requested` for a tree that is not parked, or whose end takes longer than the bound of a cancel (#1850): it goes on. An undo that failed rejects with `ExecutionError.CompensationFailed`.
 */
async function endedParked(
  parts: ExecutionTreeParts,
  state: TreeState,
  record: Turn | undefined,
): Promise<ExecutionCancelOutcome> {
  const isIngress = !runsForeground(parts.role ?? DEFAULT_EXECUTION_ROLE);
  if (isIngress || record?.status !== ExecutionRecordStatus.Paused)
    return ExecutionCancelOutcome.Requested;
  const startedVersion = record.configVersion ?? state.startedVersion;
  const end = () => failedUndoThrown(endHeld(parts, { ...state, startedVersion }));
  const ended = await new CancelBound(parts).within(treeOf(state), end, undefined);
  if (ended === undefined) return ExecutionCancelOutcome.Requested;
  // any other error is how the tree ended before this call had its lease
  return ended instanceof Error ? ExecutionCancelOutcome.AlreadyOver : ExecutionCancelOutcome.Ended;
}

/**
 * A tree at rest ended here, paused for an answer or parked. One of a workflow this instance does not have is left to an
 * instance that has it (#1863): another workflow's graph knows none of its undos.
 */
async function endedAtRest(
  parts: ExecutionTreeParts,
  tree: ExecutionTreeOfThread & { readonly threadId: string },
  isPausedRun: boolean,
): Promise<ExecutionCancelOutcome> {
  const state = stateOf(parts, tree, tree.threadId);
  const record = await rootRecordOf(parts.deps, state);
  if (record !== undefined && record.workflow !== parts.deps.config.name)
    return ExecutionCancelOutcome.Requested;
  if (!isPausedRun) return endedParked(parts, state, record);
  // `false`: moved on meanwhile (a resume took it), its holder reads the request
  // an end that takes longer than the bound goes on here (#1850): the tree is asked, not over
  const bound = new CancelBound(parts);
  return (await cancelledPaused(parts, state, state.runId, { bound })) && !bound.isPending
    ? ExecutionCancelOutcome.Ended
    : ExecutionCancelOutcome.Requested;
}

/** The cancel of a tree that does not run here: a tree at rest ended now, a run elsewhere left to its holder, an ended one left as it is. */
async function cancelledAtRest(
  parts: ExecutionTreeParts,
  tree: ExecutionTreeOfThread & { readonly threadId: string },
): Promise<ExecutionCancelOutcome> {
  const durable = await executionStateOf(parts, tree).catch((error: unknown) => {
    // a checkpoint of the tree no key opens, a child's too (#1925): its undo cannot be read, as `app.cancel` says
    if (unsealErrorOf(error) === undefined) throw error;
    throw undoBlockedError(stateOf(parts, tree, tree.threadId));
  });
  switch (durable.status) {
    case DurableExecutionStatus.Paused:
    case DurableExecutionStatus.Running:
      return endedAtRest(parts, tree, durable.status === DurableExecutionStatus.Paused);
    case DurableExecutionStatus.NotStarted:
      return ExecutionCancelOutcome.AwaitingStart;
    default:
      // it ended between the request and now: the request goes with the tree's keys
      await parts.trees.deleteAllInTree(treeOf(stateOf(parts, tree, tree.threadId)));
      return ExecutionCancelOutcome.AlreadyOver;
  }
}
