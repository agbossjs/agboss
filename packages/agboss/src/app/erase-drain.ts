import {
  ErasureStatus,
  type ErasureJob,
  type ErasureScope,
  type ScopedTree,
} from "../infrastructure/execution-erasure.js";
import type { Milliseconds } from "../units/index.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { Progress } from "./erase-report.js";
import { ErasureStep, ErasureTreesFailedError, treesOf, type TreeFailures } from "./erase-scope.js";
import { ExecutionCancelOutcome } from "./execution-control.js";
import { RunnerLease } from "./erase-runner-lease.js";
import { isAbandonedAt, waitingAfter } from "./erase-waiting.js";
import type { EraseOptions } from "./erase-types.js";
import {
  DEFAULT_DRAIN,
  POLL,
  RELEASED,
  RUNNER_LEASE,
  TERMINAL,
  save,
  sourcesOf,
  type EraseSurface,
} from "./erase-surface.js";

/** Phase 1 of an erasure of a scope (#1471, ADR-0037): every live tree cancelled, and the wait for their undos. */

const NO_WAIT = 0 as Milliseconds;

/** The trees whose cancel failed, by root, each with what it failed on: cancelled again in every round of the drain. */
type Uncancelled = Map<
  string,
  {
    readonly tree: ScopedTree;
    readonly error: unknown;
    /** Its end failed after the drain went on: it is among the cancelled trees already. */
    readonly isCounted?: true | undefined;
  }
>;

/**
 * Phase 1 for one tree: its cancel mark and the cancel of its run, wherever it runs. `false` when there was nothing to
 * cancel: a tree already erased (#1604: another erasure marked it since the page was read, so either call is refused with
 * `ExecutionError.Erased`), and one that never started (its id claimed, its start refused or lost before it had a thread).
 * A tree at rest is ended here (#1863); an undo longer than `POLL` goes on while the other trees are cancelled, and is waited
 * for with them: one that hangs is given up when the request's time has passed, as one on another instance.
 */
async function cancelled(
  surface: EraseSurface,
  tree: ScopedTree,
  onLateFailure: (error: unknown) => void,
): Promise<boolean> {
  const mark = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  try {
    await surface.leases.requestCancel(mark);
    const outcome = await surface.control?.cancelExecution({
      ...mark,
      threadId: tree.threadId,
      ownerId: tree.ownerId,
      endsWithin: POLL,
      onLateFailure,
    });
    return outcome !== ExecutionCancelOutcome.AwaitingStart;
  } catch (error) {
    if (error instanceof ExecutionError.Erased) return false;
    // its undo was tried and failed: the tree is over, there is nothing left to cancel
    if (error instanceof ExecutionError.CompensationFailed) return true;
    throw error;
  }
}

/** The roots of the scope that are not over (not finished, failed, cancelled or stopped), and those whose state could not be read. */
async function undrained(
  surface: EraseSurface,
  scope: ErasureScope,
  skipped: ReadonlyMap<string, unknown>,
  lease: RunnerLease,
): Promise<{ readonly live: readonly string[]; readonly unread: TreeFailures }> {
  const live: string[] = [];
  const unread: TreeFailures = new Map();
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const { tenantId, rootExecutionId, threadId, isErased } of page) {
      if (isErased || surface.control === undefined || skipped.has(rootExecutionId)) continue;
      await lease.renewed();
      try {
        const tree = { tenantId, rootExecutionId, threadId };
        const state = await surface.control.executionStateOf(tree);
        if (!TERMINAL.has(state.status)) live.push(rootExecutionId);
      } catch (error) {
        unread.set(rootExecutionId, error);
      }
    }
  return { live, unread };
}

/**
 * `trees` cancelled, one after another: how many had begun, of those that are not erased. One that fails is kept in `failed`,
 * one that does not leaves it. A tree that is over already counts too: a request finished by another instance then gives the
 * same number, whatever the first one ended.
 */
async function cancelledOf(
  surface: EraseSurface,
  trees: readonly ScopedTree[],
  failed: Uncancelled,
  lease: RunnerLease,
): Promise<number> {
  let count = 0;
  for (const tree of trees) {
    if (tree.isErased) continue;
    await lease.renewed();
    const isCounted = failed.get(tree.rootExecutionId)?.isCounted;
    // before the call: an end that fails as the call returns puts it back
    failed.delete(tree.rootExecutionId);
    try {
      const isCancelled = await cancelled(surface, tree, (error) => {
        surface.onLateFailure?.(
          `the end of execution ${tree.rootExecutionId} failed after its erasure went on: ${String(error)}`,
        );
        if (error instanceof ExecutionError.CompensationFailed) return;
        failed.set(tree.rootExecutionId, { tree, error, isCounted: true });
      });
      if (isCancelled && isCounted !== true) count += 1;
    } catch (error) {
      failed.set(tree.rootExecutionId, { tree, error, isCounted });
    }
  }
  return count;
}

/**
 * Phase 1: every live tree cancelled, then the wait for the undos. A cancel that failed is asked for again in every round:
 * one lost call never gives up the undo of a live tree. `left`: the roots still undone when `timeout` passes, and those
 * that could not be cancelled or read by then (`failed`) — nobody knows of them that their undo is over.
 */
async function drained(
  surface: EraseSurface,
  scope: ErasureScope,
  timeout: Milliseconds,
  lease: RunnerLease,
): Promise<{
  readonly cancelled: number;
  readonly left: readonly string[];
  readonly failed: ReadonlyMap<string, unknown>;
  /** Those of `failed` whose cancel failed: nobody told them to stop. */
  readonly uncancelled: readonly string[];
}> {
  const uncancelled: Uncancelled = new Map();
  let count = 0;
  for await (const page of treesOf(sourcesOf(surface), scope))
    count += await cancelledOf(surface, page, uncancelled, lease);
  const deadline = surface.clock.now().getTime() + timeout;
  let look = await undrained(surface, scope, uncancelled, lease);
  while (
    look.live.length + look.unread.size + uncancelled.size > 0 &&
    surface.clock.now().getTime() < deadline
  ) {
    await surface.clock.sleep(POLL);
    const again = [...uncancelled.values()].map(({ tree }) => tree);
    count += await cancelledOf(surface, again, uncancelled, lease);
    look = await undrained(surface, scope, uncancelled, lease);
  }
  const failed: TreeFailures = new Map(look.unread);
  for (const [root, { error }] of uncancelled) failed.set(root, error);
  return {
    cancelled: count,
    left: [...look.live, ...failed.keys()],
    failed,
    uncancelled: [...uncancelled.keys()],
  };
}

/** The progress without the wait of an earlier look. */
function withoutWait(progress: Progress): Progress {
  const { waiting, ...rest } = progress;
  // Stryker disable next-line ConditionalExpression: equivalent: JSON.stringify drops waiting: undefined and no reader inspects object identity or keys
  return waiting === undefined ? progress : rest;
}

/** Whether the request goes past an undo that is left: `abandonUndo` at a run's end, or in a look once the request's time has passed. */
const isGivenUp = (options: EraseOptions, waiting: Progress["waiting"]): boolean =>
  waiting === undefined ? options.abandonUndo === true : isAbandonedAt(options, waiting);

/** The end of phase 1 kept: a request that ends here is over for this runner, so asked again at once, or with `abandonUndo`, it runs again. */
const savedDrain = (
  surface: EraseSurface,
  job: ErasureJob,
  progress: Progress,
  stuck: boolean,
): Promise<void> =>
  stuck
    ? save(surface, job, ErasureStatus.Blocked, progress, RELEASED)
    : save(surface, job, ErasureStatus.Erasing, progress, RUNNER_LEASE);

/**
 * Phase 1 of a job still blocked: the cancels and the drain; `stuck` when an undo has not drained and `abandonUndo` was not
 * given. Without it a tree that failed fails the request too, by name, once the others are cancelled: a store erases by the
 * selector, so nothing of the scope is erased until every tree of it is known to be over, or is given up on.
 */
export async function draining(
  surface: EraseSurface,
  job: ErasureJob,
  at: {
    readonly scope: ErasureScope;
    readonly options: EraseOptions;
    readonly from: Progress;
    /** The recovery sweep's: one look, which never waits. An undo it finds running gets the request's time over several looks. */
    readonly isLook: boolean;
  },
): Promise<{ readonly progress: Progress; readonly stuck: boolean }> {
  if (job.status !== ErasureStatus.Blocked) return { progress: at.from, stuck: false };
  const { options, isLook } = at;
  const lookedAt = surface.clock.now().getTime();
  // kept without the wait: a runner that dies here leaves none, and the undos get their full time again
  const from = withoutWait(at.from);
  const lease = new RunnerLease(surface, job, { status: ErasureStatus.Blocked, progress: from });
  const timeout = isLook ? NO_WAIT : (options.undoDrainTimeout ?? DEFAULT_DRAIN);
  const drain = await drained(surface, at.scope, timeout, lease);
  const waiting = isLook ? waitingAfter(at.from, { at: lookedAt, ...drain }) : undefined;
  const stuck = drain.left.length > 0 && !isGivenUp(options, waiting);
  const progress: Progress = {
    ...from,
    // Stryker disable next-line ConditionalExpression: equivalent: JSON.stringify drops waiting: undefined and readers treat missing and undefined identically
    ...(stuck && waiting !== undefined ? { waiting } : {}),
    cancelled: drain.cancelled,
    unfinishedUndo: drain.left,
  };
  await savedDrain(surface, job, progress, stuck);
  if (stuck && drain.failed.size > 0)
    throw new ErasureTreesFailedError(drain.failed, {
      jobId: job.jobId,
      step: ErasureStep.Cancel,
    });
  return { progress, stuck };
}
