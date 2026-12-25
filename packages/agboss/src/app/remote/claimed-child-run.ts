import { ExecutionCancelledError } from "../../core/errors.js";
import { ExecutionPausedError, ExecutionStoppedError, isPause } from "../../app/lease-stopped.js";
import { leaseScope } from "../lease-scope.js";
import { isStop } from "../interrupt-requests.js";
import type { HeldExecutionLease } from "../execution-leases.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { isLeftToSweep, stopIfRootEnded, watchRunningChild } from "./child-watch.js";
import { completedChild } from "./child-completion.js";
import { requeueIfStillClaimed } from "./look-pacing.js";
import { announcePass } from "./child-end-event.js";
import type { ChildWorkerParts } from "./child-workers.js";
import { treeRefusalOf } from "./tree-refusal.js";

/**
 * Whether a claimed child starts nothing (#1882), read once from its tree's marks when its lease is held and before its first step:
 * the tree is cancelled or stopped, paused by an operator or held by the framework. The watch looks for the first time 10 s later,
 * so a child queued before the mark would run steps, their effects included. A claim is a take of a lease, where a mark that cannot
 * be read never counts as none (#1238).
 */
async function isBarred(
  { leases, log }: Pick<ChildWorkerParts, "leases" | "log">,
  row: QueuedChildExecution,
  lease: HeldExecutionLease,
): Promise<boolean> {
  const refusal = await leaseScope(lease, () => treeRefusalOf(leases, row));
  if (refusal?.isUnread === true) {
    const { executionId, tenantId } = row;
    const text = `the child ${executionId} is not started: the marks of its tree could not be read: ${String(refusal.error.cause)}`;
    log.warn("child-queue.failed", text, { executionId, tenantId });
  }
  return refusal !== undefined;
}

/**
 * A claimed child run under its held lease (#333 PR 2, PR 4): by a general worker, and by the fork of an
 * isolated worker (#1286b). A cancel of its tree, a lease lost and the worker's interruption stop it; a
 * pass that ended answered or failed retires the lease, a paused one leaves it for the resume.
 *
 * Its tree's marks are read under the lease before the graph starts and before each further step (#1859, #1882): the claim says
 * nothing of them. On a tree with a mark, or whose marks cannot be read, nothing starts: as a parked child it leaves its row
 * `Running` and its lease released. How the tree ends or rests is its waiting parent's to say, from the same mark: a child that
 * ended first would fail a cancelled tree. `false` when nothing started: no end is to be told, or a parent that still waits would
 * have the child claimed again at once, and again.
 */
/** Aborts the child's run with the stop, pause, or cancel error its lease found. */
const abortForCause = (stop: AbortController, cause: unknown): void => {
  if (isPause(cause)) {
    stop.abort(new ExecutionPausedError({ message: "the child's tree was paused" }));
    return;
  }
  stop.abort(
    isStop(cause)
      ? new ExecutionStoppedError({ message: "the child's tree was stopped" })
      : new ExecutionCancelledError({ message: "the child's tree was cancelled" }),
  );
};

/** Completes a claimed child run, retires its lease when over, and notifies waiting parents. */
async function finishClaimed(
  parts: ChildWorkerParts,
  row: QueuedChildExecution,
  stop: AbortController,
  ran: NonNullable<Awaited<ReturnType<typeof completedChild>>>,
  signal: AbortSignal,
): Promise<boolean> {
  const { pass, done } = ran;
  // answered or failed: its lease is retired, no stale worker takes it again (#520)
  const isRetired = pass.end.status !== ExecutionRecordStatus.Paused && !isLeftToSweep(signal);
  // announced by the completion that won, never by its parent (#562), while this pass still
  // holds the lease; then the waiting parent reads the row, before the lease's cleanup (#917)
  await announcePass(parts.queue, pass, done);
  remoteChildSignals.ended(treeKeyOf(row.tenantId, row.executionId));
  if (!done && !stop.signal.aborted) {
    const text = `child execution ${row.executionId} ended, but its tree no longer waits for it`;
    parts.log.warn("child-queue.not-completed", text, {
      executionId: row.executionId,
      tenantId: row.tenantId,
    });
  }
  return isRetired;
}

export async function executeClaimed(
  parts: ChildWorkerParts,
  row: QueuedChildExecution,
  lease: HeldExecutionLease,
): Promise<boolean> {
  if (await isBarred(parts, row, lease)) {
    await lease.release();
    return false;
  }
  await ranUnderLease(parts, row, lease);
  return true;
}

/** The child's pass, watched, its end told and its lease given back. */
async function ranUnderLease(
  parts: ChildWorkerParts,
  row: QueuedChildExecution,
  lease: HeldExecutionLease,
): Promise<void> {
  const { queue, interruption } = parts;
  const stop = new AbortController();
  lease.beforeEachStep(async () => {
    const found = await treeRefusalOf(parts.leases, row);
    // it reaches the steps beside this one too, as when the watch finds it
    if (found?.isImmediate === true) stop.abort(found.error);
    if (found !== undefined) throw found.error;
  });
  const signal = AbortSignal.any([stop.signal, interruption, lease.signal]);
  const watching = watchRunningChild(parts, row, stop, lease);
  // a write of the child refused by its root's cancel stops it at once (#909)
  lease.whenCancelFound((cause) => {
    abortForCause(stop, cause);
  });
  let isRetired = false;
  let isLeft = false;
  try {
    await stopIfRootEnded(parts, row, stop, signal);
    // stopped before its first step: its row stays `Running`, for the sweep of an ended tree or the next take of its lease
    if (signal.aborted) return;
    const run = (registry: ChildWorkerParts["registry"]) =>
      completedChild({ ...parts, registry }, row, lease, signal);
    const ran = await (parts.onTreeRegistry?.(row, parts.registry, run) ?? run(parts.registry));
    isLeft = ran === "left";
    if (ran === undefined || ran === "left") return;
    isRetired = await finishClaimed(parts, row, stop, ran, signal);
  } finally {
    stop.abort();
    await watching;
    await lease.release({ isRetired });
    // its tree's profile cannot be built here (#1665): queued again, and passed by from the next claim on
    if (isLeft) await requeueIfStillClaimed(queue, row, () => undefined);
  }
}
