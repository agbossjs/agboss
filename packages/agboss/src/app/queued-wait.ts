import type { Clock } from "../infrastructure/clock.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { DEFAULT_UNKNOWN_CODEC_WAIT, type PayloadCodec } from "../storage/payload-codec.js";

/** How long a queued root waits for a worker that can run it, when the one that claimed it cannot (`unknownCodecWait`). */
export const waitForAbleOf = (codec: Pick<PayloadCodec, "unknownWait"> | undefined): number =>
  codec?.unknownWait ?? DEFAULT_UNKNOWN_CODEC_WAIT;

/** How long the root has waited since it was queued, once that is as long as it may; `undefined` before: another worker may run it. */
export function overdueOf(
  { queuedAt }: Pick<QueuedRootExecution, "queuedAt">,
  clock: Pick<Clock, "now">,
  codec: Pick<PayloadCodec, "unknownWait"> | undefined,
): number | undefined {
  const waitedMs = clock.now().getTime() - queuedAt.getTime();
  return waitedMs < waitForAbleOf(codec) ? undefined : waitedMs;
}
