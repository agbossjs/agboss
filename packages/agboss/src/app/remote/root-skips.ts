import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RootClaimCodecs } from "../../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { minutes } from "../../units/index.js";

/** How long a root waits before a worker that may not start it says so, and how often it says it again. */
const BLOCKED_AFTER = minutes(5);
const BLOCKED_AGAIN = minutes(10);
/** How often a worker that found nothing to claim asks whether something waits all the same. */
const BLOCKED_LOOK = minutes(1);

/** What the log of a root worker's skips reads and writes. */
export interface SkipParts {
  readonly queue: Pick<RootExecutionQueueRepository, "codecBlocked" | "countByStatus">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
}

/**
 * Tells every unread root a look passed over for a codec this worker has no decoder for (#1689): its codec, its thread, how long it
 * has waited and how many roots were skipped in all (the unread ones and the later roots of their threads). A store with no
 * `codecBlocked` skips nothing by codec, and there is nothing to tell. How many were skipped.
 */
export async function skipsLogged(parts: SkipParts, codecs: RootClaimCodecs): Promise<number> {
  const skipped = await parts.queue.codecBlocked?.(codecs, Number.MAX_SAFE_INTEGER);
  if (skipped === undefined || skipped.count === 0) return 0;
  const now = parts.clock.now().getTime();
  for (const row of skipped.rows)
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
  return skipped.count;
}

/**
 * Tells of queued roots this worker's build may not start: the claim found none for it, and the same longest-waiting root is
 * there a minute later, five minutes old or more. A root queued by a newer build is one, and so is a root whose snapshot is no
 * longer stored or cannot be continued here: without a build that may start it, it waits for ever, and only the queue's age
 * grows. Said at most every ten minutes; the store is asked at most once a minute.
 */
export class BlockedRoots {
  #lookAt = Number.NEGATIVE_INFINITY;
  #oldest: number | undefined;

  constructor(private readonly parts: SkipParts) {}

  /** After a claim that found nothing: `skipped` of the queued roots were passed over for their codec, and told of already. */
  async look(skipped: number): Promise<void> {
    const now = this.parts.clock.now().getTime();
    if (now < this.#lookAt) return;
    this.#lookAt = now + BLOCKED_LOOK;
    const { queued, oldestQueuedAt } = await this.parts.queue.countByStatus();
    const blocked = queued - skipped;
    const oldest = blocked > 0 ? oldestQueuedAt?.getTime() : undefined;
    const isSame = oldest !== undefined && oldest === this.#oldest;
    this.#oldest = oldest;
    if (!isSame || now - oldest < BLOCKED_AFTER) return;
    this.#lookAt = now + BLOCKED_AGAIN;
    this.parts.log.warn(
      "root-queue.build-blocked",
      `${String(blocked)} queued roots wait that this build may not start: a newer build queued them, or the build that did left no snapshot this one can continue from — start an instance of the build that queued them, or cancel them`,
      { attributes: { blocked, waitedMs: now - oldest } },
    );
  }
}
