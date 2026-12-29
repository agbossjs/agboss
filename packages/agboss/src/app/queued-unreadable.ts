import { StoreError } from "../core/error-families/store-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import type { AppDeps } from "./app-deps.js";
import { QueueCodecUnknownError } from "./queue-codec-unknown.js";
import { QueuePayloadUnreadableError } from "./queue-payload-unreadable.js";
import { overdueOf } from "./queued-wait.js";
import { openedQueuedPayload } from "./root-queue-payload.js";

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
  const waitedMs = overdueOf(row, deps.steering.clock, deps.steering.codec);
  return waitedMs === undefined
    ? undefined
    : new QueueCodecUnknownError({ codec: error.codec, waitedMs });
}

/**
 * The payload of a claimed row, `undefined` when it cannot be opened here, the reason when no worker is waited for any more: a payload
 * past its limit (#1689), and once the row has waited `unknownWait` one of a codec this build has no decoder for or one that does
 * not open (`queue.payload-unreadable`, #1609). Its caller ends the root failed, recorded, and the row with it, never a row every
 * worker claims and puts back.
 */
export async function openedPayloadOf(
  deps: AppDeps,
  row: QueuedRootExecution,
): Promise<Awaited<ReturnType<typeof openedQueuedPayload>> | Error> {
  try {
    const { seal, codec, clock } = deps.steering;
    const opened =
      row.payload === null ? undefined : await openedQueuedPayload(seal, row, row.payload, codec);
    if (opened !== undefined) return opened;
    const waitedMs = overdueOf(row, clock, codec);
    return waitedMs === undefined ? undefined : new QueuePayloadUnreadableError({ waitedMs });
  } catch (error) {
    // an unknown codec within its wait: the row goes back to the queue, for a worker that reads it
    return unreadableFor(deps, row, error);
  }
}
