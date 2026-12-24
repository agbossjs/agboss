import { StoreError } from "../core/error-families/store-errors.js";
import { DEFAULT_UNKNOWN_CODEC_WAIT } from "../storage/payload-codec.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import type { AppDeps } from "./app-deps.js";
import { failedOutcome } from "../run/execute.js";
import { rootRecordOf } from "./ended-tree.js";
import { QueueCodecUnknownError } from "./queue-codec-unknown.js";
import { openedQueuedPayload } from "./root-queue-payload.js";
import type { TreeState } from "./tree-move-types.js";

/** The end of a root whose tree is over for good (#1689): no record is left to say why, so the worker's log does. */
export const TREE_OVER = {
  kind: "ended",
  status: ExecutionRecordStatus.Failed,
  unrecorded: "its tree is erased, or ended and collected",
} as const;

/**
 * What ends a root whose payload cannot be opened (#1689): a payload past the limit, always; a codec this build has no decoder
 * for, once the row has waited `unknownWait` for a worker that has (`queue.codec-unknown`) — until then `undefined`: another
 * worker may read it. Any other failure is rethrown.
 */
export function unreadableFor(
  deps: AppDeps,
  row: QueuedRootExecution,
  error: unknown,
): Error | undefined {
  if (error instanceof StoreError.PayloadTooLarge) return error;
  if (!(error instanceof StoreError.UnknownCompressionCodec)) throw error;
  const waitedMs = deps.steering.clock.now().getTime() - row.queuedAt.getTime();
  const wait = deps.steering.codec?.unknownWait ?? DEFAULT_UNKNOWN_CODEC_WAIT;
  return waitedMs < wait ? undefined : new QueueCodecUnknownError({ codec: error.codec, waitedMs });
}

/** A record the root's run could not start: ended failed with the reason (it never ran a step). */
export async function failedStart(deps: AppDeps, state: TreeState, error: unknown): Promise<void> {
  const record = await rootRecordOf(deps, state).catch(() => undefined);
  if (record === undefined) return;
  // what it spent before its first step stays in its record (#1609)
  const outcome = { ...failedOutcome(error, []), costUsd: record.costUsd };
  await deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Queued, outcome);
  await deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Running, outcome);
}

/**
 * The payload of a claimed row, `undefined` when it cannot be opened here, `"failed"` once its root was ended for a payload no
 * worker can ever read — a codec this build has no decoder for, one past its limit (#1689): retrying cannot change it, so the
 * root ends failed, recorded, and the row with it, never a row every worker claims and puts back.
 */
export async function openedPayloadOf(
  deps: AppDeps,
  row: QueuedRootExecution,
): Promise<Awaited<ReturnType<typeof openedQueuedPayload>> | "failed"> {
  try {
    return row.payload === null
      ? undefined
      : await openedQueuedPayload(deps.steering.seal, row, row.payload, deps.steering.codec);
  } catch (error) {
    const reason = unreadableFor(deps, row, error);
    // an unknown codec within its wait: the row goes back to the queue, for a worker that reads it
    if (reason === undefined) return undefined;
    const { tenantId, executionId, threadId } = row;
    const state = { runId: executionId, threadId, tenantId, startedVersion: deps.config.version };
    await failedStart(deps, state, reason);
    return "failed";
  }
}
