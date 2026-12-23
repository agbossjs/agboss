import { FileRepository } from "../infrastructure/file.repository.js";
import { businessKeyConflict } from "../infrastructure/idempotency-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { EnqueueRootOutcome } from "../infrastructure/root-queue-results.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { erasedFencedOf } from "./cancel-fenced.js";
import { checkedRequest, requestOf } from "./enqueue-checks.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import { ensuredQueuedRecord } from "./queued-record.js";
import { openedRoot, type OpenedRoot } from "./enqueue-row.js";
import type { EnqueuedExecution, EnqueueOptions } from "./enqueue-types.js";
import type { WorkflowApp } from "./workflow-app.js";

/**
 * `app.enqueue` (#1614, ADR-0045): a root execution accepted into the durable root queue and answered at once — no lease, no
 * step in this process. In this order, so a crash at any point loses nothing and leaves nothing a retry cannot repair:
 *   1. validate (the input, the callers, the contexts, the budgets) and claim the execution's id — an erasure block on the
 *      tenant, owner or thread refuses it here (`ErasureInProgressError`), before anything is written;
 *   2. offload the inline files over the cap under `fileOwnerId = executionId`: the queue row holds only compact refs, and a
 *      worker that claims it a millisecond later finds the bytes;
 *   3. `rootQueue.enqueue` — the commit and deduplication point: a replay answers the first root (`deduplicated: true`), a
 *      business key with other input is `IdempotencyError.KeyConflict`, an erased tree is refused; the blobs of a root that
 *      was not queued are deleted (best effort);
 *   4. the thread and the root's `queued` record, idempotently by `(tenantId, runId = executionId)` — a worker that claimed the
 *      row first wrote it already, and a late ingress never writes a second one or moves `running` / `answered` back; each
 *      write refuses a tree an erasure finished meanwhile (`ExecutionError.Erased`: the root never runs, and nothing of it
 *      comes back);
 *   5. wake the workers.
 * Past step 3 the root runs whatever happens here: a failure of steps 4 and 5 is logged and the root answered — the worker that
 * claims it writes the thread and the record itself —, never thrown, so a caller's retry never queues a second root.
 */

/** The root `enqueue` answers for a row the queue holds. */
const answerOf = (
  row: OpenedRoot["row"],
  deduplicated: boolean,
  status: ExecutionRecordStatus = row.status,
): EnqueuedExecution => ({
  executionId: row.executionId,
  threadId: row.threadId,
  tenantId: row.tenantId,
  workflow: row.workflow,
  start: row.start,
  status,
  queuedAt: row.queuedAt,
  deduplicated,
});

/**
 * A replayed root's status as it is now: its record's — the row keeps the end of the first pass only (a root that rested
 * `paused` and was answered since is `answered`) —, else the row's while no record was written yet.
 */
async function statusNowOf(
  parts: EnqueueParts,
  row: OpenedRoot["row"],
): Promise<ExecutionRecordStatus> {
  const record = await parts.deps.turns.findByTenantIdAndRunId(row.tenantId, row.executionId);
  return (
    Object.values(ExecutionRecordStatus).find((known) => known === record?.status) ?? row.status
  );
}

/** Deletes the blobs `enqueue` offloaded for a root that was not queued: best effort, the sweep of orphans is the net. */
async function droppedBlobs(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  try {
    await parts.deps.container
      .get(FileRepository)
      .deleteByOwner({ tenantId: root.tenantId, ownerId: root.executionId });
  } catch {
    // an orphan sweep removes them: the refusal being answered is what matters
  }
}

/** What a queue that did not take the root answers: the first root of a replayed key, or the refusal. */
async function refusedAnswer(
  parts: EnqueueParts,
  outcome: Exclude<EnqueueRootOutcome, { readonly kind: "enqueued" }>,
  root: OpenedRoot,
  call: EnqueueOptions,
): Promise<EnqueuedExecution> {
  if (outcome.kind === "replayed") {
    // a key replays only for the owner it was made for, and on the thread a caller names: any other asker learns no id
    const { row } = outcome;
    const isSameAsker =
      row.ownerId === root.ownerId &&
      (call.threadId === undefined || row.threadId === call.threadId);
    if (!isSameAsker) throw businessKeyConflict({ effect: "app.enqueue" });
    return answerOf(row, true, await statusNowOf(parts, row));
  }
  if (outcome.kind === "conflict") throw businessKeyConflict({ effect: "app.enqueue" });
  throw erasedFencedOf({
    scopeKey: "enqueue",
    tenantId: root.tenantId,
    leaseExecutionId: root.executionId,
    rootExecutionId: root.executionId,
    token: 0,
    name: "app.enqueue",
  });
}

/** The root's tree refused its bookkeeping: an erasure of it finished since the queue took it — the root never runs. */
const isErasedMeanwhile = (error: unknown): boolean => error instanceof ExecutionError.Erased;

/**
 * A bookkeeping write that failed after the commit point: the root is queued and runs all the same — the worker that claims it
 * writes the thread, the record and its stamp itself —, so `enqueue` answers it; only a refusal that means it never runs (its
 * tree erased meanwhile) is thrown.
 */
function deferred(parts: EnqueueParts, root: OpenedRoot, what: string, error: unknown): void {
  if (isErasedMeanwhile(error)) throw error;
  parts.deps.log.warn(
    "root-queue.bookkeeping-deferred",
    `root ${root.executionId} is queued; its ${what} is left to the worker that claims it: ${String(error)}`,
    { executionId: root.executionId, tenantId: root.tenantId },
  );
}

/**
 * The thread and the root's `queued` record, the build stamp, the wake-up: once the queue holds the root. A thread of another
 * owner refuses the root (withdrawn; a worker that claimed it first refuses it too); any other failure is deferred to the worker.
 */
async function recordedRoot(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  const { deps } = parts;
  const { tenantId, executionId } = root;
  try {
    await ensuredQueuedRecord(deps, root);
  } catch (error) {
    if (error instanceof ExecutionError.ThreadOwnerMismatch) {
      // two owners racing one thread id: the first created it, the other's root is withdrawn and refused — as `execute` does
      await parts.rootQueue.withdrawQueuedByExecutionId(tenantId, executionId).catch(() => false);
      await droppedBlobs(parts, root);
      throw error;
    }
    deferred(parts, root, "thread and record", error);
  }
  await stampedAndWoken(parts, root);
}

/** The root's build stamp and the workers' wake-up: a failure of either is deferred, as the record's is. */
async function stampedAndWoken(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  const { tenantId, executionId } = root;
  await parts.deps.buildStamp?.stamp(tenantId, executionId).catch((error: unknown) => {
    deferred(parts, root, "build stamp", error);
  });
  await Promise.resolve(parts.rootQueue.notifyWorkAvailable?.()).catch((error: unknown) => {
    deferred(parts, root, "wake-up", error);
  });
}

/** `app.enqueue` of one workflow. */
export const enqueueOf =
  (parts: EnqueueParts): WorkflowApp["enqueue"] =>
  async (start, input, ...[given]) => {
    const call: EnqueueOptions = given ?? {};
    const requested = requestOf(call);
    const checked = await parts.admit(requested, () => checkedRequest(parts, start, input, call));
    const root = await openedRoot(parts, call, checked, requested);
    const outcome = await parts.rootQueue.enqueue(root.row).catch(async (error: unknown) => {
      await droppedBlobs(parts, root);
      throw error;
    });
    if (outcome.kind !== "enqueued") {
      await droppedBlobs(parts, root);
      return refusedAnswer(parts, outcome, root, call);
    }
    await recordedRoot(parts, root);
    return answerOf(outcome.row, false);
  };
