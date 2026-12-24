import {
  ErasureStatus,
  type ErasureJob,
  type ErasureScope,
  type ScopedTree,
} from "../infrastructure/execution-erasure.js";
import type { Milliseconds } from "../units/index.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { reportOf, type Progress } from "./erase-report.js";
import { erasedRag, notReachedRags, reachedRags } from "./erase-rags.js";
import { ErasureStep, ErasureTreesFailedError, keysOf, treesOf } from "./erase-scope.js";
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
  erasablesOf,
  save,
  sourcesOf,
  type EraseSurface,
} from "./erase-surface.js";

/** The two phases of an erasure of a scope (#1471, ADR-0037): the block's drain, then `erased_at` and the data maps. */

const NO_WAIT = 0 as Milliseconds;

/** What failed at a tree, by its root: one tree never keeps the others from their turn, and none is left unsaid. */
type TreeFailures = Map<string, unknown>;

/** The trees whose cancel failed, by root, each with what it failed on: cancelled again in every round of the drain. */
type Uncancelled = Map<string, { readonly tree: ScopedTree; readonly error: unknown }>;

/**
 * Phase 1 for one tree: its cancel mark and the cancel of its run, wherever it runs. `false` when there was nothing to
 * cancel: a tree already erased (#1604: another erasure marked it since the page was read, so either call is refused with
 * `ExecutionError.Erased`), and one that never started (its id claimed, its start refused or lost before it had a thread).
 */
async function cancelled(surface: EraseSurface, tree: ScopedTree): Promise<boolean> {
  const mark = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  try {
    await surface.leases.requestCancel(mark);
    const outcome = await surface.control?.cancelExecution({
      ...mark,
      threadId: tree.threadId,
      ownerId: tree.ownerId,
    });
    return outcome !== ExecutionCancelOutcome.AwaitingStart;
  } catch (error) {
    if (error instanceof ExecutionError.Erased) return false;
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

/** `trees` cancelled, one after another: how many there were to cancel. One that fails is kept in `failed`, one that does not leaves it. */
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
    try {
      if (await cancelled(surface, tree)) count += 1;
      failed.delete(tree.rootExecutionId);
    } catch (error) {
      failed.set(tree.rootExecutionId, { tree, error });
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

/** `erased_at` on every tree of the scope; the trees that could not be marked, once all the others are. */
async function markedErased(
  surface: EraseSurface,
  scope: ErasureScope,
  lease: RunnerLease,
): Promise<TreeFailures> {
  const failed: TreeFailures = new Map();
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const { tenantId, rootExecutionId, ownerId, threadId } of page) {
      await lease.renewed();
      try {
        // awaited in the `try`: a store may throw at once instead of rejecting (the SQLite one does)
        await surface.leases.markErased({ tenantId, rootExecutionId, ownerId, threadId });
      } catch (error) {
        failed.set(rootExecutionId, error);
      }
    }
  return failed;
}

/**
 * The request fails by the trees no mark was set on, their ids kept in its progress: a store erases by the selector, not by
 * tree, and a tree that can still write would put its data back after it. The runner lease is given back.
 */
async function failedMarks(
  surface: EraseSurface,
  job: ErasureJob,
  progress: Progress,
  failed: TreeFailures,
): Promise<never> {
  const kept = { ...progress, unmarked: [...failed.keys()] };
  // the ids are for the status: a store that cannot keep them either does not hide what the marks failed on
  await save(surface, job, ErasureStatus.Erasing, kept, RELEASED).catch(() => undefined);
  throw new ErasureTreesFailedError(failed, { jobId: job.jobId, step: ErasureStep.Mark });
}

/** Phase 2: `erased_at` on every tree, then each store's data map, saved after each store. */
export async function erasing(
  surface: EraseSurface,
  job: ErasureJob,
  scope: ErasureScope,
  start: Progress,
): Promise<Progress> {
  const lease = new RunnerLease(surface, job, { status: ErasureStatus.Erasing, progress: start });
  const failed = await markedErased(surface, scope, lease);
  // every tree is marked now: what an earlier attempt failed at is over
  const { unmarked: over, ...marked } = start;
  if (failed.size > 0) return failedMarks(surface, job, marked, failed);
  // the status names them no more, whatever a store does next
  if (over !== undefined) await save(surface, job, ErasureStatus.Erasing, marked);
  let progress: Progress = marked;
  for (const [name, store] of erasablesOf(surface)) {
    if (name in progress.stores) continue;
    const done = await store.eraseData({ scope, keys: () => keysOf(sourcesOf(surface), scope) });
    progress = { ...progress, stores: { ...progress.stores, [name]: reportOf(done) } };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  return ragsErased(surface, job, scope, progress);
}

/** Phase 2 for the knowledge bases (`@Rag`): the sources the selector reaches delete their passages, one saved step each; the ones it cannot reach by its key are named. */
async function ragsErased(
  surface: EraseSurface,
  job: ErasureJob,
  scope: ErasureScope,
  start: Progress,
): Promise<Progress> {
  const rags = surface.rags ?? [];
  const missed = new Set(notReachedRags(rags, scope));
  let progress = start;
  for (const rag of reachedRags(rags, scope).concat(rags.filter((one) => missed.has(one.name)))) {
    const name = `rag:${rag.name}`;
    if (name in progress.stores) continue;
    const done = missed.has(rag.name)
      ? { erased: {}, tombstoned: {}, cleared: {}, notSelected: [rag.name] }
      : await erasedRag(rag, scope);
    progress = { ...progress, stores: { ...progress.stores, [name]: reportOf(done) } };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  return progress;
}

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
  const { waiting: _before, ...from } = at.from;
  // renewed without the wait: a runner that dies here leaves none, and the undos get their full time again
  const lease = new RunnerLease(surface, job, { status: ErasureStatus.Blocked, progress: from });
  const timeout = isLook ? NO_WAIT : (options.undoDrainTimeout ?? DEFAULT_DRAIN);
  const drain = await drained(surface, at.scope, timeout, lease);
  const waiting = isLook ? waitingAfter(at.from, { at: lookedAt, ...drain }) : undefined;
  const isAbandoned =
    waiting === undefined ? options.abandonUndo === true : isAbandonedAt(options, waiting);
  const stuck = drain.left.length > 0 && !isAbandoned;
  const progress: Progress = {
    ...from,
    ...(stuck && waiting !== undefined ? { waiting } : {}),
    cancelled: drain.cancelled,
    unfinishedUndo: drain.left,
  };
  const isFailed = stuck && drain.failed.size > 0;
  // a request that ends here is over for this runner: asked again at once, or with abandonUndo, it runs again
  await save(
    surface,
    job,
    stuck ? ErasureStatus.Blocked : ErasureStatus.Erasing,
    progress,
    stuck ? RELEASED : RUNNER_LEASE,
  );
  if (isFailed)
    throw new ErasureTreesFailedError(drain.failed, {
      jobId: job.jobId,
      step: ErasureStep.Cancel,
    });
  return { progress, stuck };
}
