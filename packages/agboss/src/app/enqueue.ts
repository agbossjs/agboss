import type { Class } from "../components/injection.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import { businessKeyConflict } from "../infrastructure/idempotency-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { NewTurn } from "../turns/index.js";
import { isOpenRoot, type EnqueueRootOutcome } from "../infrastructure/root-queue-results.js";
import { erasedFencedOf } from "./cancel-fenced.js";
import { checkedRequest, requestOf } from "./enqueue-checks.js";
import { endedRefusal } from "./enqueue-ended.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import {
  droppedBlobs,
  isKeyed,
  keptSnapshot,
  recordedRoot,
  replayedWrites,
  savedRow,
  threadAfterRow,
} from "./enqueue-recorded.js";
import { closedUnused, openedRoot, payloadOf, type OpenedRoot } from "./enqueue-row.js";
import type { EnqueuedExecution, EnqueueOptions } from "./enqueue-types.js";
import { ensuredThread, queuedTurnOf } from "./queued-record.js";
import type { WorkflowApp } from "./workflow-app.js";

/**
 * `app.enqueue` (#1614, ADR-0045): a root execution accepted into the durable root queue and answered at once — no lease, no
 * step in this process. In this order, so a crash at any point loses nothing and leaves nothing a retry cannot repair:
 *   1. validate (the input, the callers, the contexts, the budgets) and claim the execution's id — an erasure block on the
 *      tenant, owner or thread refuses it here (`ErasureInProgressError`), before anything is written;
 *   2. offload the inline files over the cap under `fileOwnerId = executionId`: the queue row holds only compact refs, and a
 *      worker that claims it a millisecond later finds the bytes;
 *   3. without a business key, the thread: a failure refuses the call with nothing queued, so the caller's retry queues the
 *      one root;
 *   4. `rootQueue.enqueue` — the commit and deduplication point: a replay answers the first root (`deduplicated: true`), a
 *      business key with other input is `IdempotencyError.KeyConflict`, an erased tree is refused; the blobs of a root that
 *      was not queued are deleted (best effort); a lost answer is asked again, and once more looked for by the root's id (`savedRow`);
 *      The snapshot of the build that queued it is then stored, or saved again: another build reads it to start the root;
 *   5. with a business key, the thread, by whoever is about to be answered the root, the first call or a replay (a refused call
 *      leaves no thread behind): a failure rejects and the root stays — a retry under the key replays it, never a second one —, unless the thread is another owner's: that
 *      root can never run, so it is marked cancelled and gives its key back;
 *   6. the root's `queued` record, idempotently by `(tenantId, runId = executionId)` — a worker that claimed the row first wrote
 *      it already, and a late ingress never writes a second one or moves `running` / `answered` back —, the build stamp, the
 *      wake-up of the workers: a failure is logged, the worker writes what is missing.
 * So nobody is answered a root whose thread is not there to cancel it by, and past step 4 the root is never withdrawn by its own
 * enqueue. Each write refuses a tree an erasure finished meanwhile (`ExecutionError.Erased`): the root never runs, and nothing
 * of it comes back. A call that stood still past the horizon, while its root ran and was collected, is
 * `ExecutionError.AlreadyTerminal`: the root was accepted, and a repeat would be a second execution.
 */

/** What is to be queued, and for which call. */
export interface EnqueueRequest {
  readonly start: Class;
  readonly input: unknown;
  readonly call: EnqueueOptions;
  /** The call as a refusal names it. */
  readonly effect: string;
  /** What the call adds to the root's row (#1615). */
  readonly named?: ((root: OpenedRoot) => OpenedRoot) | undefined;
}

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
 * A replayed root answered with its status as it is now: its record's — the row keeps the end of the first pass only (a root
 * that rested `paused` and was answered since is `answered`) —, else the row's while no record was written yet. A root still to
 * run with no record may have no thread either (its first call failed, or died, before it): both written here, before the answer.
 */
async function replayedAnswer(
  parts: EnqueueParts,
  row: OpenedRoot["row"],
): Promise<EnqueuedExecution> {
  const record = await parts.deps.turns.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record === undefined && isOpenRoot(row)) await replayedWrites(parts, row);
  // the call that queued it may have died before it woke the workers (#1865)
  if (row.status === ExecutionRecordStatus.Queued) remoteChildSignals.rootQueued();
  const status = Object.values(ExecutionRecordStatus).find((known) => known === record?.status);
  return answerOf(row, true, status);
}

/** The run that holds the root's slot key, answered as a replay; one of another tenant, or of another workflow or start, is not. */
async function keptAnswer(
  parts: EnqueueParts,
  { tenantId, row: { workflow, start } }: OpenedRoot,
  executionId: string | undefined,
  effect: string,
): Promise<EnqueuedExecution> {
  const row =
    executionId === undefined
      ? undefined
      : await parts.rootQueue.findByTenantIdAndExecutionId(tenantId, executionId);
  // another build's schedule started it: what its first call did not write is its own workflow's to write
  if (row?.workflow !== workflow || row.start !== start) throw businessKeyConflict({ effect });
  await keptSnapshot(parts, row);
  return replayedAnswer(parts, row);
}

/** What a queue that did not take the root answers: the first root of a replayed key, or the refusal. */
async function refusedAnswer(
  parts: EnqueueParts,
  outcome: Exclude<EnqueueRootOutcome, { readonly kind: "ended" }>,
  root: OpenedRoot,
  request: EnqueueRequest,
): Promise<EnqueuedExecution> {
  const { effect } = request;
  // an operator's key whose row outlived its time (#1615): the run it started is answered still. The slot key has the digest of the key under the secret of now: after the key's own time a rotated secret does not find it
  if (outcome.kind === "slot-taken" && root.row.scheduleSlotKey !== undefined)
    return keptAnswer(parts, root, outcome.executionId, effect);
  // a taken schedule slot (#1615) is no replay, nor is a save that came too late: a root of `app.enqueue` carries neither a slot key nor a deadline, so a store that answers one is broken
  if (outcome.kind === "slot-taken" || outcome.kind === "late")
    throw new Error(
      `unreachable: the root queue answered ${outcome.kind} to a root of no schedule (${root.executionId})`,
    );
  if (outcome.kind === "replayed") {
    // a key replays only for the owner it was made for, and on the thread a caller names: any other asker learns no id
    const { row } = outcome;
    const { call } = request;
    const isSameAsker =
      row.ownerId === root.ownerId &&
      (call.threadId === undefined || row.threadId === call.threadId);
    if (!isSameAsker) throw businessKeyConflict({ effect });
    await keptSnapshot(parts, row);
    return replayedAnswer(parts, row);
  }
  if (outcome.kind === "conflict") throw businessKeyConflict({ effect });
  throw erasedFencedOf({
    scopeKey: "enqueue",
    tenantId: root.tenantId,
    leaseExecutionId: root.executionId,
    rootExecutionId: root.executionId,
    token: 0,
    name: effect,
  });
}

/** The root's `queued` record as it will be written and, without a business key, its thread; a failure leaves no blob. */
async function readied(
  parts: EnqueueParts,
  call: EnqueueOptions,
  root: OpenedRoot,
): Promise<NewTurn> {
  try {
    const record = await queuedTurnOf(parts.deps, root);
    if (!isKeyed(root)) await ensuredThread(parts.deps, root);
    return record;
  } catch (error) {
    await droppedBlobs(parts, root);
    await closedUnused(parts, call, root);
    throw error;
  }
}

/** The row the queue holds for this very root: saved now, or by a save of it whose answer was lost. */
const ownRowOf = (outcome: EnqueueRootOutcome, root: OpenedRoot): OpenedRoot["row"] | undefined => {
  if (outcome.kind === "enqueued") return outcome.row;
  if (outcome.kind !== "replayed") return undefined;
  return outcome.row.executionId === root.executionId ? outcome.row : undefined;
};

/** `app.enqueue` of one workflow. */
export const enqueueOf =
  (parts: EnqueueParts): WorkflowApp["enqueue"] =>
  (start, input, ...[call = {}]) =>
    enqueuedAs(parts, { start, input, call, effect: "app.enqueue" });

/** A root queued for the caller of `request.effect`, or the answer of the one its key already has. */
export async function enqueuedAs(
  parts: EnqueueParts,
  request: EnqueueRequest,
): Promise<EnqueuedExecution> {
  const { start, input, call, named = (root) => root } = request;
  const requested = requestOf(call);
  const checked = await parts.admit(requested, () => checkedRequest(parts, start, input, call));
  const root = named(await openedRoot(parts, call, checked, requested));
  const record = await readied(parts, call, root);
  const outcome = await savedRow(parts, root);
  const row = ownRowOf(outcome, root);
  if (row === undefined) {
    // accepted by an earlier save, ran and over (#1689): the files under its id are its execution's
    if (outcome.kind === "ended") throw endedRefusal(root);
    await droppedBlobs(parts, root);
    // after the blobs: one whose removal failed keeps the fence row until the orphan sweep took it
    await closedUnused(parts, call, root);
    return refusedAnswer(parts, outcome, root, request);
  }
  await keptSnapshot(parts, row);
  if (isKeyed(root)) await threadAfterRow(parts, root);
  await recordedRoot(parts, { ...root, row }, record);
  const { seal, codec } = parts.deps.steering;
  parts.experiments?.mirrored({ row: root.row, payload: payloadOf(checked), seal, codec });
  return answerOf(row, false);
}
