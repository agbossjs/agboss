import { ExecutionError } from "../core/error-families/run-errors.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import { failedOutcome } from "../run/execute.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { OpenedRoot } from "./enqueue-row.js";
import { ensuredQueuedRecord } from "./queued-record.js";

/**
 * What `app.enqueue` writes once the queue holds the root (#1614, #1609): the thread, the `queued` record, the build stamp and
 * the wake-up. Past the commit point the root runs whatever happens here, unless it is withdrawn first: a failure of the thread
 * or the record withdraws it — atomically against a claim, its business key forgotten — and refuses the call, so nobody is
 * answered a root whose thread does not exist yet (no cancel could reach it, another owner could take its thread id); only a
 * root a worker claimed first is answered, its worker writing the thread and the record itself.
 */

/** Deletes the blobs `enqueue` offloaded for a root that was not queued: best effort, the sweep of orphans is the net. */
export async function droppedBlobs(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  try {
    await parts.deps.container
      .get(FileRepository)
      .deleteByOwner({ tenantId: root.tenantId, ownerId: root.executionId });
  } catch {
    // an orphan sweep removes them: the refusal being answered is what matters
  }
}

/** The root's tree refused its bookkeeping: an erasure of it finished since the queue took it — the root never runs. */
const isErasedMeanwhile = (error: unknown): boolean => error instanceof ExecutionError.Erased;

/** A write past the commit point that failed on a root that runs anyway (a worker claimed it): logged, never thrown. */
function deferred(parts: EnqueueParts, root: OpenedRoot, what: string, error: unknown): void {
  if (isErasedMeanwhile(error)) throw error;
  parts.deps.log.warn(
    "root-queue.bookkeeping-deferred",
    `root ${root.executionId} is queued; its ${what} is left to the worker that claims it: ${String(error)}`,
    { executionId: root.executionId, tenantId: root.tenantId },
  );
}

/** A `queued` record the failed bookkeeping may have written after all (its answer lost) of a root withdrawn: ended failed. */
async function endedRecordOf(parts: EnqueueParts, root: OpenedRoot, error: unknown): Promise<void> {
  const { turns } = parts.deps;
  const record = await turns.findByTenantIdAndRunId(root.tenantId, root.executionId);
  if (record?.status !== ExecutionRecordStatus.Queued) return;
  await turns.completeIfStatus(record.id, ExecutionRecordStatus.Queued, failedOutcome(error, []));
}

/**
 * The thread or the record failed: the root withdrawn — its key forgotten, so a retry under it queues anew — and the call
 * refused; or, a claim having won, answered (a thread of another owner is refused either way: its worker refuses it too).
 */
async function refusedOrDeferred(
  parts: EnqueueParts,
  root: OpenedRoot,
  error: unknown,
): Promise<void> {
  if (isErasedMeanwhile(error)) throw error;
  const { tenantId, executionId } = root;
  const isWithdrawn = await parts.rootQueue
    .withdrawQueuedByExecutionId(tenantId, executionId, { forgetKey: true })
    .catch(() => false);
  if (isWithdrawn) await endedRecordOf(parts, root, error).catch(() => undefined);
  if (isWithdrawn || error instanceof ExecutionError.ThreadOwnerMismatch) {
    await droppedBlobs(parts, root);
    throw error;
  }
  deferred(parts, root, "thread and record", error);
}

/** The root's build stamp and the workers' wake-up: its thread and record are there, so a failure of either is deferred. */
async function stampedAndWoken(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  const { tenantId, executionId } = root;
  await parts.deps.buildStamp?.stamp(tenantId, executionId).catch((error: unknown) => {
    deferred(parts, root, "build stamp", error);
  });
  await Promise.resolve(parts.rootQueue.notifyWorkAvailable?.()).catch((error: unknown) => {
    deferred(parts, root, "wake-up", error);
  });
}

/** The thread and the root's `queued` record, the build stamp, the wake-up: once the queue holds the root. */
export async function recordedRoot(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  try {
    await ensuredQueuedRecord(parts.deps, root);
  } catch (error) {
    await refusedOrDeferred(parts, root, error);
  }
  await stampedAndWoken(parts, root);
}
