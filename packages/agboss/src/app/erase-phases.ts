import {
  ErasureStatus,
  type ErasureJob,
  type ErasureScope,
  type ScopedTree,
  type StoreErasure,
} from "../infrastructure/execution-erasure.js";
import { UnreadableRecords } from "../infrastructure/unreadable-records.js";
import type { Milliseconds } from "../units/index.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { reportOf, type Progress } from "./erase-report.js";
import { erasedRag, notReachedRags, reachedRags } from "./erase-rags.js";
import { isRecord } from "./erase-json.js";
import { ErasureError, keysOf, treesOf } from "./erase-scope.js";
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

/**
 * Phase 1 for one tree: its cancel mark and the cancel of its run, wherever it runs; `false` for a tree another
 * erasure marked erased since the page was read (#1604: its mark refused with `ExecutionError.Erased`) — nothing to
 * cancel there, and the drain goes on without a retry.
 */
async function cancelled(surface: EraseSurface, tree: ScopedTree): Promise<boolean> {
  const mark = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  try {
    await surface.leases.requestCancel(mark);
  } catch (error) {
    if (error instanceof ExecutionError.Erased) return false;
    throw error;
  }
  await surface.control?.cancelExecution({
    ...mark,
    threadId: tree.threadId ?? "",
    ownerId: tree.ownerId,
  });
  return true;
}

/** The roots of the scope that are not over: not finished, failed, cancelled or stopped. */
async function undrained(surface: EraseSurface, scope: ErasureScope): Promise<string[]> {
  const live: string[] = [];
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const tree of page) {
      if (tree.isErased || surface.control === undefined) continue;
      const state = await surface.control.executionStateOf({
        tenantId: tree.tenantId,
        rootExecutionId: tree.rootExecutionId,
        threadId: tree.threadId ?? "",
      });
      if (!TERMINAL.has(state.status)) live.push(tree.rootExecutionId);
    }
  return live;
}

/** Phase 1: every live tree cancelled, then the wait for the undos; the roots still undone when `timeout` passes. */
async function drained(
  surface: EraseSurface,
  scope: ErasureScope,
  timeout: Milliseconds,
): Promise<{ readonly cancelled: number; readonly left: readonly string[] }> {
  let count = 0;
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const tree of page) {
      if (tree.isErased) continue;
      if (await cancelled(surface, tree)) count += 1;
    }
  const deadline = surface.clock.now().getTime() + timeout;
  let left = await undrained(surface, scope);
  while (left.length > 0 && surface.clock.now().getTime() < deadline) {
    await surface.clock.sleep(POLL);
    left = await undrained(surface, scope);
  }
  return { cancelled: count, left };
}

/** What a store says it erased. One that says nothing (an adapter that forgot its `return`) may have erased nothing. */
function answeredBy(name: string, answer: StoreErasure | undefined): StoreErasure {
  if (isRecord(answer)) return answer;
  throw new ErasureError(
    `the ${name} store did not say what it erased: its eraseData must return a StoreErasure`,
  );
}

/**
 * Phase 2: `erased_at` on every tree, then each store's data map, saved after each store. A store that holds a record it
 * cannot read is not saved as done, and the others are erased all the same (#1400): no retry reads that record, so to
 * stop at it would keep the erased's data in every store after it. The phase then fails, the job unfinished.
 */
export async function erasing(
  surface: EraseSurface,
  job: ErasureJob,
  scope: ErasureScope,
  start: Progress,
): Promise<Progress> {
  for await (const page of treesOf(sourcesOf(surface), scope))
    for (const tree of page)
      await surface.leases.markErased({
        tenantId: tree.tenantId,
        rootExecutionId: tree.rootExecutionId,
        ownerId: tree.ownerId,
        threadId: tree.threadId,
      });
  let progress = start;
  const unreadable = new UnreadableRecords();
  for (const [name, store] of erasablesOf(surface)) {
    if (name in progress.stores) continue;
    const done = await unreadable.past(() =>
      store.eraseData({ scope, keys: () => keysOf(sourcesOf(surface), scope) }),
    );
    if (done === undefined) continue;
    const report = reportOf(answeredBy(name, done.value));
    progress = { ...progress, stores: { ...progress.stores, [name]: report } };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  progress = await ragsErased(surface, job, scope, progress);
  unreadable.check();
  return progress;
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

/** Phase 1 of a job still blocked: the cancels and the drain; `stuck` when an undo has not drained and `abandonUndo` was not given. */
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
  return { progress, stuck };
}
