import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { TREE_OVER, unreadableFor } from "./queued-unreadable.js";
import { startNamed, validStartInput } from "../flow/runtime/start-input.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { totalCost } from "../finops/usage.js";
import { runningOutcome, failedOutcome } from "../run/execute.js";
import { queuedTurnFrom, type QueuedTurn } from "../run/queued-turn.js";
import { runOpenedAgent } from "../run/run-agent.js";
import { openExecutionBudgets } from "../run/run-budgets.js";
import { isThreadRefusal } from "../run/thread.js";
import { StatusTrigger } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import { knownCancelMark } from "./cancel-marks.js";
import { endCancelled, type CancelParts } from "./cancel-requests.js";
import { rootRecordOf } from "./ended-tree.js";
import { isHandedOver } from "./handed-over.js";
import { ensuredQueuedRecord } from "./queued-record.js";
import { releasedKeyOf, type RefusedRootParts } from "./refused-root.js";
import { openedQueuedPayload } from "./root-queue-payload.js";
import { executionEventAt } from "./run-events.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoves, TreeState } from "./tree-move-types.js";
import { ExecutionStatus } from "./types.js";
import { isMovedUnbegun, isStoreUnanswered, isUnbegun } from "./unbegun-root.js";

/**
 * A root claimed from the durable queue, run on this instance (#1614, ADR-0045): what a root worker does with a row it
 * claimed. In this order, so a crash at any point leaves what recovery or the next claim can finish:
 *   1. open the payload (a sealed one no key opens is refused, never guessed at);
 *   2. the thread and the `queued` record exist, idempotently — the ingress may have died after the queue row, or the worker
 *      may be faster than the ingress; a thread of another owner or another workflow is never adopted;
 *   3. the tree's lease, taken at once or not at all: a taken one puts the row back in the queue;
 *      a cancel or stop mark is read under it, and one that cannot be read is no proof of none: the row goes back too (#1609);
 *   4. the record moves `queued → running` by compare-and-set under the lease (never an append: one record per run); one that is
 *      `running` already with no checkpoint was moved by a worker that never began it (`unbegun-root.ts`), and is begun here;
 *   5. a cancel or a stop that landed while the row was queued or claimed ends the root before its first step;
 *   6. otherwise the first pass runs through `moves.first` under that lease, on the id the ingress claimed.
 * The caller writes the queue row's end from the answer. A store call of unknown outcome before the root began never fails it
 * (#1609): the row goes back to the queue. The move it gave up on may have landed, or land later: step 4 takes both.
 */

/** What the worker does with the queue row after it ran. */
export type QueuedRootEnd =
  /** The root ended or rests: the row gets this status. `unrecorded` says why when no record is left that could. */
  | {
      readonly kind: "ended";
      readonly status: ExecutionRecordStatus;
      readonly unrecorded?: string;
    }
  /** The tree's lease is another's: the row goes back to the queue. */
  | { readonly kind: "locked" }
  /** A store did not answer before the root began: no step ran, the row goes back to the queue (#1609). */
  | { readonly kind: "unstarted" }
  /** The payload cannot be opened here (no key, damaged): another instance may; the row goes back to the queue. */
  | { readonly kind: "unreadable" };

/** What running a queued root needs of its workflow's app. */
export interface QueuedRootParts {
  readonly deps: AppDeps;
  readonly moves: TreeMoves;
  /** What ending a root by a mark needs: its leases are the ones the root's tree is held with. */
  readonly cancel: CancelParts & Pick<RefusedRootParts, "rootQueue">;
}

/** Runs one claimed root; `undefined` when it was handed over mid-run: the row stays `Running`, the recovery sweep continues the tree. */
export type RunQueuedRoot = (row: QueuedRootExecution) => Promise<QueuedRootEnd | undefined>;

const STATUS_OF: Readonly<Record<ExecutionStatus, ExecutionRecordStatus>> = {
  [ExecutionStatus.Finished]: ExecutionRecordStatus.Answered,
  [ExecutionStatus.Paused]: ExecutionRecordStatus.Paused,
  [ExecutionStatus.Stopped]: ExecutionRecordStatus.Stopped,
  [ExecutionStatus.Cancelled]: ExecutionRecordStatus.Cancelled,
};

const failed: QueuedRootEnd = { kind: "ended", status: ExecutionRecordStatus.Failed };
const UNSTARTED: QueuedRootEnd = { kind: "unstarted" };

/** The row's end for a record that is not `queued` any more: what another path made of it. */
async function endOfMoved(
  parts: QueuedRootParts,
  state: TreeState,
): Promise<QueuedRootEnd | undefined> {
  const status = (await rootRecordOf(parts.deps, state))?.status;
  const ended = Object.values(ExecutionRecordStatus).find((known) => known === status);
  // running or paused: another holder moves it, the recovery sweep continues it — the row is not this worker's to end
  const { Running, Paused, Queued } = ExecutionRecordStatus;
  if (ended === undefined || [Running, Paused, Queued].includes(ended)) return undefined;
  return { kind: "ended", status: ended };
}

/** A record the root's run could not start: ended failed with the reason (it never ran a step). */
async function failedStart(
  parts: QueuedRootParts,
  state: TreeState,
  error: unknown,
): Promise<void> {
  const record = await rootRecordOf(parts.deps, state).catch(() => undefined);
  if (record === undefined) return;
  // what it spent before its first step stays in its record (#1609)
  const outcome = { ...failedOutcome(error, []), costUsd: record.costUsd };
  await parts.deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Queued, outcome);
  await parts.deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Running, outcome);
}

/** The root ended before its first step by the cancel or stop mark it found: its undo (none ran), its record, its events. */
async function endedByMark(
  parts: QueuedRootParts,
  state: TreeState,
  lease: Parameters<typeof endCancelled>[2],
): Promise<QueuedRootEnd> {
  const ended = await endCancelled(parts.cancel, state, lease);
  if (ended instanceof Error) return failed;
  return { kind: "ended", status: STATUS_OF[ended.status] };
}

/** What a claimed row is once its payload, thread and record are in order: the run to make. */
interface PreparedRoot {
  readonly state: TreeState;
  readonly contexts: ExecutionContextValues;
  readonly input: unknown;
  readonly turn: QueuedTurn;
}

/** Whether `prepared` is the end of the row already (the payload cannot be run), not a run to make. */
const isEnd = (prepared: PreparedRoot | QueuedRootEnd): prepared is QueuedRootEnd =>
  "kind" in prepared;

/**
 * The payload of a claimed row, `undefined` when it cannot be opened here, `"failed"` once its root was ended for a payload no
 * worker can ever read — a codec this build has no decoder for, one past its limit (#1689): retrying cannot change it, so the
 * root ends failed, recorded, and the row with it, never a row every worker claims and puts back.
 */
async function openedPayloadOf(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
): Promise<Awaited<ReturnType<typeof openedQueuedPayload>> | "failed"> {
  const { deps } = parts;
  try {
    return row.payload === null
      ? undefined
      : await openedQueuedPayload(deps.steering.seal, row, row.payload, deps.steering.codec);
  } catch (error) {
    const reason = unreadableFor(deps, row, error);
    // an unknown codec within its wait: the row goes back to the queue, for a worker that reads it
    if (reason === undefined) return undefined;
    const { tenantId, executionId, threadId } = row;
    const state = { runId: executionId, threadId, tenantId, startedVersion: deps.config.version };
    await failedStart(parts, state, reason);
    return "failed";
  }
}

/** Steps 1 and 2: the payload opened, the input valid, the thread (never another owner's) and the `queued` record in place. */
async function preparedRoot(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
): Promise<PreparedRoot | QueuedRootEnd> {
  const { deps } = parts;
  const { tenantId, executionId, threadId, ownerId } = row;
  const opened = await openedPayloadOf(parts, row);
  if (opened === "failed") return failed;
  if (opened === undefined) return { kind: "unreadable" };
  const { contexts } = opened;
  const state: TreeState = {
    runId: executionId,
    threadId,
    tenantId,
    startedVersion: deps.config.version,
    origin: contexts.mesh?.trusted?.origin,
  };
  let input: unknown;
  try {
    input = validStartInput(startNamed(deps.graph, row.start), opened.input);
  } catch (error) {
    // a payload that is no input of its start: nothing can run it
    await failedStart(parts, state, error);
    return failed;
  }
  try {
    const root = { executionId, threadId, tenantId, ownerId, start: row.start, input };
    const turn = await ensuredQueuedRecord(deps, root);
    return { state, contexts, input, turn: queuedTurnFrom(turn) };
  } catch (error) {
    // its tree is over for good (#1689): erased, or ended and collected. No worker can run the row, so it ends, and its business
    // key stays used: the root may have run before, and a repeat under the key must not run it again
    if (error instanceof ExecutionError.Erased) return TREE_OVER;
    // another owner's thread, or another workflow's, is never adopted (two roots raced one id): the root is refused
    if (!isThreadRefusal(error)) throw error;
    // it can never run: its business key is given back (#1609), as the ingress that queued it would have
    if (row.idempotencyKeyDigest !== undefined)
      await releasedKeyOf({ ...parts.cancel, cancel: parts.cancel }, row);
    return failed;
  }
}

/** Steps 4 to 6 under the held lease: the record moved, a mark found, or the first pass run. */
async function runUnderLease(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
  run: PreparedRoot,
  lease: HeldExecutionLease,
): Promise<QueuedRootEnd | undefined> {
  const { deps } = parts;
  const { state, contexts, input, turn } = run;
  const { executionId, threadId, ownerId } = row;
  const mark = () => knownCancelMark(parts.cancel.leases, treeOf(state));
  if ((await mark()) === undefined) return UNSTARTED;
  const start = { executionId, threadId, start: row.start, ownerId, contexts };
  const budgets = await openExecutionBudgets(deps, start, turn.earlier);
  const running = runningOutcome([], totalCost(turn.earlier));
  const context = { trigger: StatusTrigger.Start };
  const moved = await deps.turns.completeIfStatus(
    turn.id,
    ExecutionRecordStatus.Queued,
    running,
    context,
  );
  // a cancel or the recovery moved it first: what they made of it is the row's end — but for a move of a worker that never
  // began the root: this worker holds the lease, and begins it
  if (!moved && !(await isMovedUnbegun(deps, state))) return endOfMoved(parts, state);
  await deps.observer.onExecutionStart(executionEventAt(state, deps));
  // read again: one that landed since is ended by it, and the first read's own is still there
  const isMarked = await mark();
  if (isMarked === undefined) return UNSTARTED;
  if (isMarked) return endedByMark(parts, state, lease);
  const begun = { start: row.start, input, threadId };
  const options = { ownerId, executionId, contexts, queuedTurn: turn };
  const result = await parts.moves.first(
    state,
    { ownerId },
    (moving, signal) => runOpenedAgent(begun, moving, { ...options, signal }, budgets),
    lease,
  );
  return { kind: "ended", status: STATUS_OF[result.status] };
}

/** The root of a row on this instance, as described above. */
export const queuedRootRunnerOf =
  (parts: QueuedRootParts): RunQueuedRoot =>
  async (row) => {
    const prepared = await preparedRoot(parts, row);
    if (isEnd(prepared)) return prepared;
    const lease = await parts.cancel.leases.tryHold(treeOf(prepared.state));
    if (lease === undefined) return { kind: "locked" };
    // `moves.first` releases it in its drain, and releasing again is nothing; a root handed over is not released: it is
    // not this instance's to give up, the lease expires or the instance that took it over keeps it
    let isHandedOverAway = false;
    try {
      return await runUnderLease(parts, row, prepared, lease);
    } catch (error) {
      if (isHandedOver(error)) {
        isHandedOverAway = true;
        return undefined;
      }
      if (isStoreUnanswered(error) && (await isUnbegun(parts.deps, prepared.state)))
        return UNSTARTED;
      // a failure of the pass is recorded by it; one before the pass (the budgets) ends the record here
      await failedStart(parts, prepared.state, error);
      return failed;
    } finally {
      if (!isHandedOverAway) await lease.release().catch(() => undefined);
    }
  };
