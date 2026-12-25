import { variantAccountOf } from "../experiments/experiment-spend.js";
import { endOfUntaken, preparedRoot, rowStateOf, type PreparedRoot } from "./prepared-root.js";
import {
  endOfMoved,
  FAILED,
  failedStart,
  parkedEnd,
  type QueuedRootEnd,
} from "./queued-root-end.js";
import { inPassOf } from "../flow/runtime/outside-step.js";
import { rootTakeOf, type HeldExecutionLease } from "./execution-leases.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { totalCost } from "../finops/usage.js";
import { runningOutcome } from "../run/execute.js";
import { parkInitialRun } from "../run/append-on-thread.js";
import { runOpenedAgent } from "../run/run-agent.js";
import { openExecutionBudgets } from "../run/run-budgets.js";
import { StatusTrigger, type Turn } from "../turns/index.js";
import type { Usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";
import { endCancelled, type CancelParts } from "./cancel-requests.js";
import { treeLostError } from "../run/ended-record.js";
import { isHandedOver } from "./handed-over.js";
import type { RefusedRootParts } from "./refused-root.js";
import { knownRootBar, type ParkedRootParts } from "./parked-roots.js";
import { executionEventAt } from "./run-events.js";
import { keptAssignment } from "./tree-assignment.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoves, TreeState } from "./tree-move-types.js";
import { ExecutionStatus } from "./types.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { isMovedUnbegun, isStoreUnanswered, isUnbegun } from "./unbegun-root.js";

/**
 * A root claimed from the durable queue, run on this instance (#1614, ADR-0045): what a root worker does with a row it
 * claimed. In this order, so a crash at any point leaves what recovery or the next claim can finish:
 *   1. the tree's lease, taken at once or not at all: a taken one puts the row back in the queue, and one refused for good, because
 *      the tree is erased or collected, ends it (#1689);
 *   2. under it (`prepared-root.ts`) a cancel or stop mark is read, and one that cannot be read is no proof of none: the row goes
 *      back too (#1609); workers that died with the root are counted, and at the limit it is held (#1878); then the payload is
 *      opened (a sealed one no key opens is refused, never guessed at). A process that dies while it opens it is so counted (#1895);
 *   3. the thread and the `queued` record exist, idempotently — the worker may be faster than the ingress, or the ingress may have
 *      died after the queue row; a thread of another owner or another workflow is never adopted;
 *      a paused root starts nothing, and its row is parked until `app.unpause` (#1890);
 *   4. the record moves `queued → running` by compare-and-set under the lease (never an append: one record per run); one that is
 *      `running` already with no checkpoint was moved by a worker that never began it (`unbegun-root.ts`), and is begun here;
 *   5. a cancel or a stop that landed while the row was queued or claimed ends the root before its first step;
 *   6. otherwise the first pass runs through `moves.first` under that lease, on the id the ingress claimed.
 * The caller writes the queue row's end from the answer. A store call of unknown outcome before the root began never fails it
 * (#1609): the row goes back to the queue. The move it gave up on may have landed, or land later: step 4 takes both.
 */

/** What running a queued root needs of its workflow's app. */
export interface QueuedRootParts {
  readonly deps: AppDeps;
  readonly moves: TreeMoves;
  /** What ending a root by a mark needs: its leases are the ones the root's tree is held with. */
  readonly cancel: CancelParts &
    Pick<RefusedRootParts, "rootQueue"> &
    Pick<ParkedRootParts, "rootQueue">;
}

/**
 * Runs one claimed root; `undefined` when the row is not this worker's any more: handed over mid-run (it stays `Running`, the recovery
 * sweep continues the tree), or its tree is paused before a step ran (parked, #1890).
 */
export type RunQueuedRoot = (row: QueuedRootExecution) => Promise<QueuedRootEnd | undefined>;

const STATUS_OF: Readonly<Record<ExecutionStatus, ExecutionRecordStatus>> = {
  [ExecutionStatus.Finished]: ExecutionRecordStatus.Answered,
  [ExecutionStatus.Paused]: ExecutionRecordStatus.Paused,
  [ExecutionStatus.Stopped]: ExecutionRecordStatus.Stopped,
  [ExecutionStatus.Cancelled]: ExecutionRecordStatus.Cancelled,
};

const UNSTARTED: QueuedRootEnd = { kind: "unstarted" };

/** The root ended before its first step by the cancel or stop mark it found: its undo (none ran), its record, its events. */
async function endedByMark(
  parts: QueuedRootParts,
  state: TreeState,
  lease: Parameters<typeof endCancelled>[2],
): Promise<QueuedRootEnd> {
  const ended = await endCancelled(parts.cancel, state, lease);
  if (ended instanceof Error) return FAILED;
  return { kind: "ended", status: STATUS_OF[ended.status] };
}

/** Step 4: the record moved to `running` under the lease; `false` when another path moved it first. */
async function isMovedHere(
  { deps }: QueuedRootParts,
  state: TreeState,
  id: string,
  costUsd: Usd,
): Promise<boolean> {
  const { Queued } = ExecutionRecordStatus;
  const context = { trigger: StatusTrigger.Start };
  const running = runningOutcome([], costUsd);
  // a cancel or the recovery moved it first: what they made of it is the row's end — but for a move of a worker that never
  // began the root: this worker holds the lease, and begins it
  if (await deps.turns.completeIfStatus(id, Queued, running, context)) return true;
  return isMovedUnbegun(deps, state);
}

/** The start told under the lease: a hook of it that lifts this root's own pause is refused (#1894), for it would wait for that lease. */
const toldStarted = (deps: AppDeps, state: TreeState): Promise<void> =>
  inPassOf(treeOf(state), () => deps.observer.onExecutionStart(executionEventAt(state, deps)));

/** A root with a mark, and a worker that died with it before: ended with its payload closed (#1895). */
async function endedUnopened(
  parts: QueuedRootParts,
  state: TreeState,
  record: Turn,
  lease: HeldExecutionLease,
): Promise<QueuedRootEnd | undefined> {
  if (!(await isMovedHere(parts, state, record.id, record.costUsd)))
    return endOfMoved(parts.deps, state);
  await toldStarted(parts.deps, state);
  return endedByMark(parts, state, lease);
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
  const bar = () => knownRootBar(parts.cancel.leases, row);
  const barred = await bar();
  if (barred === undefined) return UNSTARTED;
  if (barred === "paused") return parkedEnd(parts, state, row, lease);
  const start = { executionId, threadId, start: row.start, ownerId, contexts };
  const account = variantAccountOf(row);
  const accounts = account === undefined ? [] : [account];
  const budgets = await openExecutionBudgets(deps, start, turn.earlier, accounts);
  if (!(await isMovedHere(parts, state, turn.id, totalCost(turn.earlier))))
    return endOfMoved(deps, state);
  // from here on the tree stays where its row sent it (#1665), however long it waits; until then the row says it
  await keptAssignment(parts.cancel.trees, treeOf(state), row);
  // read again: one that landed since is ended by it, and the first read's own is still there
  const now = await bar();
  if (now === undefined) return UNSTARTED;
  if (now === "paused") return parkedEnd(parts, state, row, lease);
  // told once: a root that goes back to the queue has not started
  await toldStarted(deps, state);
  if (now === "ending") return endedByMark(parts, state, lease);
  const begun = { start: row.start, input, threadId };
  const options = { ownerId, executionId, contexts, queuedTurn: turn };
  const result = await parts.moves.first(
    state,
    { ownerId },
    (moving, signal) => runOpenedAgent(begun, moving, { ...options, signal }, budgets),
    lease,
    (moving) => parkInitialRun(begun, moving, options, budgets),
  );
  return { kind: "ended", status: STATUS_OF[result.status] };
}

/** Whether `error` says nothing of the root: a store did not answer, and no step of it ran. */
const isUnstartedFor = async (
  parts: QueuedRootParts,
  state: TreeState,
  error: unknown,
): Promise<boolean> => isStoreUnanswered(error) && (await isUnbegun(parts.deps, state));

/** Steps 2 to 6 under the lease this worker took. */
async function runTaken(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
  lease: HeldExecutionLease,
): Promise<QueuedRootEnd | undefined> {
  const prepared = await preparedRoot(parts, row, lease);
  if ("end" in prepared) return prepared.end;
  if ("isHeld" in prepared) return undefined;
  const state = rowStateOf(parts.deps, row);
  try {
    return "marked" in prepared
      ? await endedUnopened(parts, state, prepared.marked, lease)
      : await runUnderLease(parts, row, prepared, lease);
  } catch (error) {
    if (isHandedOver(error)) throw error;
    if (await isUnstartedFor(parts, state, error)) return UNSTARTED;
    // a failure of the pass is recorded by it; one before the pass (the budgets) ends the record here
    const end = await failedStart(parts.deps, state, error, lease);
    // another worker has the root (#1850): neither its row nor its lease is this one's to give up
    if (end === undefined) throw treeLostError(state.runId);
    return end;
  }
}

/** The root of a row on this instance, as described above. */
export const queuedRootRunnerOf =
  (parts: QueuedRootParts): RunQueuedRoot =>
  async (row) => {
    const state = rowStateOf(parts.deps, row);
    const lease = await parts.cancel.leases.tryHold(treeOf(state), {
      ...rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Recovered),
      isReading: true,
    });
    if (lease === undefined) return (await endOfUntaken(parts, row)) ?? { kind: "locked" };
    // `moves.first` releases it in its drain, and releasing again is nothing; a root handed over is not released: it is
    // not this instance's to give up, the lease expires or the instance that took it over keeps it
    let isHandedOverAway = false;
    try {
      return await runTaken(parts, row, lease);
    } catch (error) {
      isHandedOverAway = isHandedOver(error);
      if (isHandedOverAway) return undefined;
      if (await isUnstartedFor(parts, state, error)) return UNSTARTED;
      // it could not be prepared, and no record may say so: the row stays claimed, and a sweep puts it back
      throw error;
    } finally {
      if (!isHandedOverAway) await lease.release().catch(() => undefined);
    }
  };
