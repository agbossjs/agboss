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
import { ErasureTreesFailedError, keysOf, treesOf } from "./erase-scope.js";
import { ExecutionCancelOutcome } from "./execution-control.js";
import type { EraseOptions } from "./erase-types.js";
import {
  DEFAULT_DRAIN,
  POLL,
  TERMINAL,
  erasablesOf,
  save,
  sourcesOf,
  type EraseSurface,
} from "./erase-surface.js";

/** The two phases of an erasure of a scope (#1471, ADR-0037): the block's drain, then `erased_at` and the data maps. */

/** What failed at a tree, by its root: one tree never keeps the others from their turn, and none is left unsaid. */
type TreeFailures = Map<string, unknown>;

/**
 * Phase 1 for one tree: its cancel mark and the cancel of its run, wherever it runs. `false` when there was nothing to
 * cancel: a tree another erasure marked erased since the page was read (#1604: its mark refused with
 * `ExecutionError.Erased`), and one that never started (its id claimed, its start refused or lost before it had a thread).
 */
async function cancelled(surface: EraseSurface, tree: ScopedTree): Promise<boolean> {
  const mark = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  try {
    await surface.leases.requestCancel(mark);
  } catch (error) {
    if (error instanceof ExecutionError.Erased) return false;
    throw error;
  }
  const outcome = await surface.control?.cancelExecution({
    ...mark,
    threadId: tree.threadId,
    ownerId: tree.ownerId,
  });
  return outcome !== ExecutionCancelOutcome.AwaitingStart;
}

/** The roots of the scope that are not over (not finished, failed, cancelled or stopped), and those whose state could not be read. */
async function undrained(
  surface: EraseSurface,
  scope: ErasureScope,
  skipped: ReadonlyMap<string, unknown>,
): Promise<{ readonly live: readonly string[]; readonly unread: TreeFailures }> {
  const live: string[] = [];
  const unread: TreeFailures = new Map();
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const { tenantId, rootExecutionId, threadId, isErased } of page) {
      if (isErased || surface.control === undefined || skipped.has(rootExecutionId)) continue;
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
 * Every tree of the scope cancelled that is not erased: how many had begun, and what failed at the others. A tree that is over
 * already counts too: a request finished by another instance then gives the same number, whatever the first one ended.
 */
async function cancelledTrees(
  surface: EraseSurface,
  scope: ErasureScope,
): Promise<{ readonly count: number; readonly failed: TreeFailures }> {
  let count = 0;
  const failed: TreeFailures = new Map();
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const tree of page) {
      if (tree.isErased) continue;
      try {
        if (await cancelled(surface, tree)) count += 1;
      } catch (error) {
        failed.set(tree.rootExecutionId, error);
      }
    }
  return { count, failed };
}

/**
 * Phase 1: every live tree cancelled, then the wait for the undos. `left`: the roots still undone when `timeout` passes, and
 * those that could not be cancelled or read by then (`failed`) — nobody knows of them that their undo is over.
 */
async function drained(
  surface: EraseSurface,
  scope: ErasureScope,
  timeout: Milliseconds,
): Promise<{
  readonly cancelled: number;
  readonly left: readonly string[];
  readonly failed: ReadonlyMap<string, unknown>;
}> {
  const { count, failed } = await cancelledTrees(surface, scope);
  const deadline = surface.clock.now().getTime() + timeout;
  let look = await undrained(surface, scope, failed);
  while (look.live.length + look.unread.size > 0 && surface.clock.now().getTime() < deadline) {
    await surface.clock.sleep(POLL);
    look = await undrained(surface, scope, failed);
  }
  const all = new Map([...failed, ...look.unread]);
  return { cancelled: count, left: [...look.live, ...all.keys()], failed: all };
}

/** `erased_at` on every tree of the scope; a tree that could not be marked fails the phase once all the others are. */
async function markedErased(surface: EraseSurface, scope: ErasureScope): Promise<void> {
  const failed: TreeFailures = new Map();
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const { tenantId, rootExecutionId, ownerId, threadId } of page)
      await surface.leases
        .markErased({ tenantId, rootExecutionId, ownerId, threadId })
        .catch((error: unknown) => failed.set(rootExecutionId, error));
  // a store erases by the selector, not by tree: a tree that can still write would put its data back after it
  if (failed.size > 0) throw new ErasureTreesFailedError(failed);
}

/** Phase 2: `erased_at` on every tree, then each store's data map, saved after each store. */
export async function erasing(
  surface: EraseSurface,
  job: ErasureJob,
  scope: ErasureScope,
  start: Progress,
): Promise<Progress> {
  await markedErased(surface, scope);
  let progress = start;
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
  at: { readonly scope: ErasureScope; readonly options: EraseOptions; readonly from: Progress },
): Promise<{ readonly progress: Progress; readonly stuck: boolean }> {
  if (job.status !== ErasureStatus.Blocked) return { progress: at.from, stuck: false };
  const drain = await drained(surface, at.scope, at.options.undoDrainTimeout ?? DEFAULT_DRAIN);
  const progress = { ...at.from, cancelled: drain.cancelled, unfinishedUndo: drain.left };
  const stuck = drain.left.length > 0 && at.options.abandonUndo !== true;
  await save(surface, job, stuck ? ErasureStatus.Blocked : ErasureStatus.Erasing, progress);
  if (stuck && drain.failed.size > 0) throw new ErasureTreesFailedError(drain.failed);
  return { progress, stuck };
}
