import { ExecutionError } from "../core/error-families/run-errors.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import type { EnqueueRootOutcome } from "../infrastructure/root-queue-results.js";
import { isStoreOutcomeUnknown } from "../infrastructure/store-call-timeout.js";
import type { NewTurn } from "../turns/index.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { OpenedRoot } from "./enqueue-row.js";

/**
 * The writes of `app.enqueue` around its commit point, the queue's row (#1614, #1609): the save whose answer is lost, and what
 * follows a row that is there. A committed row is never withdrawn by the call that wrote it — a replay may have been answered
 * it, a worker may have claimed it —: what fails after it is logged and left to the worker, which writes it itself.
 */

/**
 * Deletes the blobs `enqueue` offloaded for a root that was not queued: best effort, the sweep of orphans is the net. Those of a
 * reserved id stay: another call may have queued this very root with them (#1609), its transport deletes them once it is over.
 */
export async function droppedBlobs(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  if (root.isReserved) return;
  try {
    await parts.deps.container
      .get(FileRepository)
      .deleteByOwner({ tenantId: root.tenantId, ownerId: root.executionId });
  } catch {
    // an orphan sweep removes them: the refusal being answered is what matters
  }
}

/** Whether the root has a business key: its row may be replayed to another caller from the moment it is there. */
export const isKeyed = (root: OpenedRoot): boolean => root.row.idempotencyKeyDigest !== undefined;

/**
 * The refusal of a save whose outcome stayed unknown. The row may be there, or land later, so its files stay. Without a key
 * nobody else can hold the root: its tree gets the durable cancel mark, which a worker reads before the first step, so the
 * refused root never runs beside the caller's retry. With a key a replay may have been answered it: no mark, the retry under
 * the key finds the root or queues it. A reserved id is another call's as well: its transport says whether it is over.
 */
async function refusedUnknown(
  parts: EnqueueParts,
  root: OpenedRoot,
  error: unknown,
): Promise<never> {
  const { tenantId, executionId } = root;
  const about = { executionId, tenantId };
  parts.deps.log.warn(
    "root-queue.enqueue-unknown",
    `whether root ${executionId} was queued is unknown; its enqueue is refused: ${String(error)}`,
    about,
  );
  if (isKeyed(root) || root.isReserved) throw error;
  try {
    const { writeCancelRequest } = await lazyLoad(import("./cancel-requests.js"));
    await writeCancelRequest(
      parts.cancel,
      { tenantId, rootExecutionId: executionId },
      { requestedAt: parts.clock.now().toISOString(), ownerId: null },
    );
  } catch (failure) {
    parts.deps.log.warn(
      "root-queue.enqueue-unmarked",
      `refused root ${executionId} could not be marked cancelled, a worker may run it: ${String(failure)}`,
      about,
    );
  }
  throw error;
}

/**
 * The root's row saved. A lost answer is asked again with the very same row — the queue answers it by its execution id, so it
 * is there once whichever of the two saves landed —; an outcome still unknown is refused (`refusedUnknown`). A save the store
 * refused wrote nothing: its files are deleted and the call rejects.
 */
export async function savedRow(parts: EnqueueParts, root: OpenedRoot): Promise<EnqueueRootOutcome> {
  try {
    return await parts.rootQueue.enqueue(root.row);
  } catch (error) {
    if (!isStoreOutcomeUnknown(error)) {
      await droppedBlobs(parts, root);
      throw error;
    }
    try {
      return await parts.rootQueue.enqueue(root.row);
    } catch {
      return refusedUnknown(parts, root, error);
    }
  }
}

/** A write past the commit point that failed: logged, never thrown — but for a tree erased meanwhile, whose root never runs. */
function deferred(parts: EnqueueParts, root: OpenedRoot, what: string, error: unknown): void {
  if (error instanceof ExecutionError.Erased) throw error;
  parts.deps.log.warn(
    "root-queue.bookkeeping-deferred",
    `root ${root.executionId} is queued; its ${what} is left to the worker that claims it: ${String(error)}`,
    { executionId: root.executionId, tenantId: root.tenantId },
  );
}

/** The root's `queued` record, its build stamp, the workers' wake-up: once the queue holds the root and its thread exists. */
export async function recordedRoot(
  parts: EnqueueParts,
  root: OpenedRoot,
  record: NewTurn,
): Promise<void> {
  const { tenantId, executionId } = root;
  const { turns, buildStamp } = parts.deps;
  await turns.appendIfRunAbsent(record).catch((error: unknown) => {
    deferred(parts, root, "record", error);
  });
  await buildStamp?.stamp(tenantId, executionId).catch((error: unknown) => {
    deferred(parts, root, "build stamp", error);
  });
  await Promise.resolve(parts.rootQueue.notifyWorkAvailable?.()).catch((error: unknown) => {
    deferred(parts, root, "wake-up", error);
  });
}
