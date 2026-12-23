import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RootClaimCodecs } from "../../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";

/** What the log of a root worker's skips reads and writes. */
export interface SkipParts {
  readonly queue: Pick<RootExecutionQueueRepository, "codecBlocked">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
}

/** How many unread roots one look reads and tells: the count says how many there are in all (review 0.1.4, M-1). */
export const SKIPS_PER_LOOK = 10;

/**
 * Tells (once per root, in `told`) every unread root a look passed over for a codec this worker has no decoder for (#1689): its codec, its thread, how long it
 * has waited and how many roots were skipped in all (the unread ones and the later roots of their threads). A store with no
 * `codecBlocked` skips nothing by codec, and there is nothing to tell.
 */
export async function skipsLogged(
  parts: SkipParts,
  codecs: RootClaimCodecs,
  told: Set<string> = new Set(),
): Promise<void> {
  const skipped = await parts.queue.codecBlocked?.(codecs, SKIPS_PER_LOOK);
  if (skipped === undefined) return;
  if (skipped.count === 0) {
    told.clear();
    return;
  }
  const now = parts.clock.now().getTime();
  for (const row of skipped.rows) {
    const key = `${row.tenantId}/${row.executionId}`;
    if (told.has(key)) continue;
    told.add(key);
    parts.log.warn(
      "root-queue.codec-skipped",
      `root ${row.executionId} is left to a worker that reads codec "${row.payloadCodec ?? "?"}": this one has no decoder for it (later roots of thread ${row.threadId} wait behind it)`,
      {
        executionId: row.executionId,
        tenantId: row.tenantId,
        attributes: {
          codec: row.payloadCodec ?? "",
          threadId: row.threadId,
          waitedMs: now - row.queuedAt.getTime(),
          skipped: skipped.count,
        },
      },
    );
  }
}
