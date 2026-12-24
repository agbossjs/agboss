import { FileRepository } from "../infrastructure/file.repository.js";
import { businessKeyConflict } from "../infrastructure/idempotency-errors.js";
import type { EnqueueRootOutcome } from "../infrastructure/root-queue-results.js";
import { checkThreadOwner } from "../run/thread.js";
import { erasedFencedOf } from "./cancel-fenced.js";
import { checkedRequest, requestOf } from "./enqueue-checks.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import { queuedTurnOf } from "./queued-record.js";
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
 *      row first wrote it already, and a late ingress never writes a second one or moves `running` / `answered` back;
 *   5. wake the workers.
 */

/** The root `enqueue` answers for a row the queue holds. */
const answerOf = (row: OpenedRoot["row"], deduplicated: boolean): EnqueuedExecution => ({
  executionId: row.executionId,
  threadId: row.threadId,
  tenantId: row.tenantId,
  workflow: row.workflow,
  start: row.start,
  status: row.status,
  queuedAt: row.queuedAt,
  deduplicated,
});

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

/**
 * The id claimed for a root that a replayed or refused business key kept out (#1689): nothing runs under it, so its fence row
 * goes with the next sweep past the horizon instead of staying for good, one per redelivered webhook. After the blobs: one
 * whose removal failed keeps the row until the orphan sweep took it. Best effort — a row that stays is harmless.
 */
async function closedUnused(
  parts: EnqueueParts,
  call: EnqueueOptions,
  outcome: EnqueueRootOutcome,
  { tenantId, executionId }: OpenedRoot,
): Promise<void> {
  const isUnused =
    outcome.kind === "conflict" ||
    (outcome.kind === "replayed" && outcome.row.executionId !== executionId);
  if (!isUnused) return;
  await parts.closeUnused(call, { tenantId, executionId }).catch(() => undefined);
}

/** What a queue that did not take the root answers: the first root of a replayed key, or the refusal. */
function refusedAnswer(
  outcome: Exclude<EnqueueRootOutcome, { readonly kind: "enqueued" }>,
  root: OpenedRoot,
  call: EnqueueOptions,
): EnqueuedExecution {
  if (outcome.kind === "replayed") {
    // a key replays only for the owner it was made for, and on the thread a caller names: any other asker learns no id
    const { row } = outcome;
    const isSameAsker =
      row.ownerId === root.ownerId &&
      (call.threadId === undefined || row.threadId === call.threadId);
    if (!isSameAsker) throw businessKeyConflict({ effect: "app.enqueue" });
    return answerOf(row, true);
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

/** The thread and the root's `queued` record, the build stamp, the wake-up: once the queue holds the root. */
async function recordedRoot(parts: EnqueueParts, root: OpenedRoot): Promise<void> {
  const { deps } = parts;
  const { tenantId, executionId, threadId, ownerId } = root;
  await deps.turns.createThread({ workflow: deps.config.name, tenantId, threadId, ownerId });
  // two owners racing one thread id: the first created it, the other's root is withdrawn and refused — as `execute` does
  try {
    await checkThreadOwner(deps.turns, deps.config.name, { tenantId, threadId, ownerId });
  } catch (error) {
    await parts.rootQueue.withdrawQueuedByExecutionId(tenantId, executionId);
    await droppedBlobs(parts, root);
    throw error;
  }
  // by `(tenantId, runId)`: a worker that claimed the row meanwhile wrote it already — never a second one
  await deps.turns.appendIfRunAbsent(await queuedTurnOf(deps, { ...root }));
  await deps.buildStamp?.stamp(tenantId, executionId);
  await parts.rootQueue.notifyWorkAvailable?.();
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
      await closedUnused(parts, call, outcome, root);
      return refusedAnswer(outcome, root, call);
    }
    await recordedRoot(parts, root);
    return answerOf(outcome.row, false);
  };
