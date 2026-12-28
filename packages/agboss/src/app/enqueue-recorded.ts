import { ExecutionError } from "../core/error-families/run-errors.js";
import { isOpenRoot } from "../infrastructure/root-queue-results.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import { StoreError } from "../core/error-families/store-errors.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import type { EnqueueRootOutcome } from "../infrastructure/root-queue-results.js";
import { isStoreOutcomeUnknown } from "../infrastructure/store-call-timeout.js";
import type { NewTurn } from "../turns/index.js";
import { refusalOfAccepted } from "./enqueue-ended.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { OpenedRoot } from "./enqueue-row.js";
import { isOwnManualSlot } from "./manual-slot-key.js";
import { queuedInputOf, queuedTurnOf } from "./queued-record.js";
import { ensuredThreadOf, isMarkedRefused } from "./refused-root.js";

/**
 * The writes of `app.enqueue` around its commit point, the queue's row (#1614, #1609): the save whose answer is lost, and what
 * follows a row that is there. A committed row is never withdrawn by the call that wrote it — a replay may have been answered
 * it, a worker may have claimed it —: what fails after it is logged and left to the worker, which writes it itself.
 */

/**
 * Deletes the blobs `enqueue` offloaded for a root that was not queued: best effort, the sweep of orphans is the net. Those of a
 * reserved id stay: another call may have queued this very root with them (#1609), its transport deletes them once it is over.
 */
export async function droppedBlobs(
  parts: EnqueueParts,
  root: Pick<OpenedRoot, "tenantId" | "executionId" | "isReserved">,
): Promise<void> {
  if (root.isReserved) return;
  try {
    await parts.deps.container
      .get(FileRepository)
      .deleteByOwner({ tenantId: root.tenantId, ownerId: root.executionId });
  } catch {
    // an orphan sweep removes them: the refusal being answered is what matters
  }
}

/**
 * Whether the root has a business key or is a schedule's slot (#1615): its row may be replayed to another caller from the moment
 * it is there, and a save whose outcome is unknown is asked again under the same key or id. A run an operator started without a key
 * is neither: nobody can ask for it again.
 */
export const isKeyed = (root: OpenedRoot): boolean =>
  root.row.idempotencyKeyDigest !== undefined ||
  (root.row.scheduleSlotKey !== undefined && !isOwnManualSlot(root.row));

/**
 * The refusal of a save whose outcome stayed unknown, its row not found. The row may still land, so its files stay. Without a key
 * nobody else can hold the root: its tree gets the durable cancel mark, which a worker reads before the first step. One window
 * stays: a save that lands after the look, claimed by a worker that reads the marks before this one is written, runs the refused
 * root beside the caller's retry (the lease's next renewal, or the checkpoint before the next step, then stops it). With a key a
 * replay may have been answered it: no mark, the retry under the key finds the root or queues it. A reserved id
 * is another call's as well: no mark, its transport says whether it is over.
 */
async function refusedUnknown(
  parts: EnqueueParts,
  root: OpenedRoot,
  error: unknown,
): Promise<never> {
  const { tenantId, executionId } = root;
  parts.deps.log.warn(
    "root-queue.enqueue-unknown",
    `whether root ${executionId} was queued is unknown; its enqueue is refused: ${String(error)}`,
    { executionId, tenantId },
  );
  if (!isKeyed(root) && !root.isReserved) await isMarkedRefused(parts, root);
  throw error;
}

/** What the queue holds under the root's own id after two lost answers: this very root, saved; `undefined` when it is not there or the look failed. */
async function landedRow(
  parts: EnqueueParts,
  root: OpenedRoot,
): Promise<EnqueueRootOutcome | undefined> {
  const row = await parts.rootQueue
    .findByTenantIdAndExecutionId(root.tenantId, root.executionId)
    .catch(() => undefined);
  if (row === undefined) return undefined;
  return row.erased === true ? { kind: "erased" } : { kind: "replayed", row };
}

/**
 * The root's row saved. A lost answer is asked again with the very same row — the queue answers it by its execution id, so it
 * is there once whichever of the two saves landed. Lost twice, the row is looked for by its id: a worker may have run it by now,
 * and a root that is there is answered, never refused. An outcome still unknown is refused (`refusedUnknown`). A save the store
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
      return (await landedRow(parts, root)) ?? (await refusedUnknown(parts, root, error));
    }
  }
}

/** A write past the commit point that failed: logged, never thrown — but for a tree erased meanwhile, whose root never runs, or ended and collected. */
async function deferred(
  parts: EnqueueParts,
  root: Pick<OpenedRoot, "tenantId" | "executionId" | "threadId">,
  what: string,
  error: unknown,
): Promise<void> {
  if (error instanceof ExecutionError.Erased) throw await refusalOfAccepted(parts, root, error);
  parts.deps.log.warn(
    "root-queue.bookkeeping-deferred",
    `root ${root.executionId} is queued; its ${what} is left to the worker that claims it: ${String(error)}`,
    { executionId: root.executionId, tenantId: root.tenantId },
  );
}

/**
 * The snapshot of this build kept for a root it queued, now or by the call a replay answers: a later build reads it to start the
 * root. Before the call is answered; a failure is logged and the root stays queued — its own build can start it, and the next
 * root this build queues, or its next start, saves the snapshot.
 */
export async function keptSnapshot(
  {
    ownBuild,
    deps,
  }: Pick<EnqueueParts, "ownBuild"> & { readonly deps: Pick<EnqueueParts["deps"], "log"> },
  row: OpenedRoot["row"],
): Promise<void> {
  if (
    ownBuild?.ref === undefined ||
    row.snapshotHash !== ownBuild.ref.snapshotHash ||
    !isOpenRoot(row)
  )
    return;
  await ownBuild.keepSnapshot().catch((error: unknown) => {
    deps.log.warn(
      "root-queue.snapshot-unsaved",
      `root ${row.executionId} is queued; whether the snapshot of its build is stored is unknown, and without it another build cannot start the root: ${String(error)}`,
      { executionId: row.executionId, tenantId: row.tenantId },
    );
  });
}

/** The root's `queued` record, its build stamp, the workers' wake-up: once the queue holds the root — `root.row` is the row it holds — and its thread exists. */
export async function recordedRoot(
  parts: EnqueueParts,
  root: OpenedRoot,
  record: NewTurn,
): Promise<void> {
  const { tenantId, executionId } = root;
  const { turns, buildStamp } = parts.deps;
  await turns
    .appendIfRunAbsent(record)
    .catch((error: unknown) => deferred(parts, root, "record", error));
  // a root pinned to a build (#1665) names the build that runs it, once it runs: a stamp of this one, a newer rank, could never be
  // lowered to it, and the only build that may move the tree would be refused as an older one
  if (root.row.targetBuildId === undefined)
    await buildStamp
      ?.stamp(tenantId, executionId)
      .catch((error: unknown) => deferred(parts, root, "build stamp", error));
  // this process's own workers first, whatever the store offers (#1865); the store tells the others
  remoteChildSignals.rootQueued();
  await Promise.resolve(parts.rootQueue.notifyWorkAvailable?.()).catch((error: unknown) =>
    deferred(parts, root, "wake-up", error),
  );
}

/** The thread of a root the queue holds, there and its owner's; a tree that is over refuses it (`refusalOfAccepted`). */
const threadOfAccepted = (parts: EnqueueParts, root: OpenedRoot["row"]): Promise<void> =>
  ensuredThreadOf(parts, root).catch(async (error: unknown) => {
    throw await refusalOfAccepted(parts, root, error);
  });

/** Whether the refusal tells the caller what became of an accepted root, or that nobody knows it (`refusalOfAccepted`). */
const saysItsEnd = (error: unknown): boolean =>
  error instanceof ExecutionError ||
  // Stryker disable next-line OptionalChaining: equivalent: StoreError.OutcomeUnknown always sets details to an object
  (error instanceof StoreError.OutcomeUnknown && error.details?.wasAccepted === true);

/**
 * The thread of a root with a business key, written after its row. A failure rejects the call and the root stays queued — a retry
 * under the key is answered it —: said in the log, by its id, unless the refusal says what became of the root. A thread that is another owner's refuses the root for ever: its key
 * is released (`releasedKeyOf`).
 */
export async function threadAfterRow(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  const { tenantId, executionId } = root;
  try {
    await threadOfAccepted(parts, root.row);
  } catch (error) {
    if (!saysItsEnd(error))
      parts.deps.log.warn(
        "root-queue.enqueue-refused-queued",
        `root ${executionId} is queued and will run, its enqueue is refused: ${String(error)} — a retry under its key is answered it`,
        { executionId, tenantId },
      );
    throw error;
  }
}

/** What the first call of a replayed root may not have written, by the replay before it is answered: the thread, then — best effort — the record. */
export async function replayedWrites(parts: EnqueueParts, row: OpenedRoot["row"]): Promise<void> {
  const { deps } = parts;
  await threadOfAccepted(parts, row);
  try {
    const input = await queuedInputOf(deps, row);
    await deps.turns.appendIfRunAbsent(await queuedTurnOf(deps, { ...row, input }));
  } catch (error) {
    await deferred(parts, row, "record", error);
  }
}
