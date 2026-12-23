import { businessKeyConflict } from "../infrastructure/idempotency-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { EnqueueRootOutcome } from "../infrastructure/root-queue-results.js";
import { erasedFencedOf } from "./cancel-fenced.js";
import { checkedRequest, requestOf } from "./enqueue-checks.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import { droppedBlobs, recordedRoot } from "./enqueue-recorded.js";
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
 * Past step 3 the root runs unless it is withdrawn: a failure of the thread or the record withdraws it (atomically against a
 * claim, its key forgotten) and refuses the call — nobody is answered a root whose thread is not there to cancel it by —; only a
 * root a worker claimed first (or whose withdrawal failed too) is answered, its worker writing the thread and the record. A
 * failure of the stamp or the wake-up is logged (`enqueue-recorded.ts`).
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
