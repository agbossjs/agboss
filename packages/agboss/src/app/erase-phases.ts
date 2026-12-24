import {
  ErasureStatus,
  type ErasureJob,
  type ErasureScope,
} from "../infrastructure/execution-erasure.js";
import { UnreadableRecords } from "../infrastructure/unreadable-records.js";
import { reportOf, type Progress } from "./erase-report.js";
import { erasedRag, notReachedRags, reachedRags } from "./erase-rags.js";
import {
  ErasureStep,
  ErasureTreesFailedError,
  keysOf,
  treesOf,
  type TreeFailures,
} from "./erase-scope.js";
import { RunnerLease } from "./erase-runner-lease.js";
import {
  RELEASED,
  answeredBy,
  erasablesOf,
  save,
  sourcesOf,
  type EraseSurface,
} from "./erase-surface.js";

/** Phase 2 of an erasure of a scope (#1471, ADR-0037): `erased_at` on every tree, then the data maps. */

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
  const lease = new RunnerLease(surface, job, { status: ErasureStatus.Erasing, progress: start });
  const failed = await markedErased(surface, scope, lease);
  // every tree is marked now: what an earlier attempt failed at is over
  const { unmarked: over, ...marked } = start;
  if (failed.size > 0) return failedMarks(surface, job, marked, failed);
  // the status names them no more, whatever a store does next
  if (over !== undefined) await save(surface, job, ErasureStatus.Erasing, marked);
  let progress: Progress = marked;
  const unreadable = new UnreadableRecords();
  for (const [name, store] of erasablesOf(surface)) {
    if (name in progress.stores) continue;
    const done = await unreadable.past(() =>
      store.eraseData({ scope, keys: () => keysOf(sourcesOf(surface), scope) }),
    );
    if (done === undefined) continue;
    const report = reportOf(answeredBy(name, "eraseData", done.value));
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
