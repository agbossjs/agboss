import { StoreError } from "../core/error-families/store-errors.js";
import { DEFAULT_UNKNOWN_CODEC_WAIT } from "../storage/payload-codec.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import type { AppDeps } from "./app-deps.js";
import { QueueCodecUnknownError } from "./queue-codec-unknown.js";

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
