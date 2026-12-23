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

/** What a worker told of its skips: each root once, and their number again when it doubled. */
export class SkipsTold {
  /** The unread roots of the last look that were told: one that is read no more is forgotten. */
  roots: ReadonlySet<string> = new Set();
  /** The number of skipped roots the log last said, or fewer when it went down since. */
  count = 0;
}

/**
 * The roots a look reads are the first few: more that queue behind them change no row, only the count. It is told again when it has at
 * least doubled, so a growing backlog is seen and a steady one does not fill the log.
 */
function countLogged({ log }: SkipParts, count: number, told: SkipsTold): void {
  if (told.count > 0 && count >= 2 * told.count) {
    log.warn(
      "root-queue.codec-skipped-count",
      `${String(count)} roots are left to workers that read their codec: this one has no decoder for them (${String(told.count)} when last told)`,
      { attributes: { skipped: count, before: told.count } },
    );
    told.count = count;
  }
  told.count = told.count === 0 ? count : Math.min(told.count, count);
}

/**
 * Tells (once per root, in `told`) every unread root a look passed over for a codec this worker has no decoder for (#1689): its codec, its thread, how long it
 * has waited and how many roots were skipped in all (the unread ones and the later roots of their threads). A store with no
 * `codecBlocked` skips nothing by codec, and there is nothing to tell.
 */
export async function skipsLogged(
  parts: SkipParts,
  codecs: RootClaimCodecs,
  told = new SkipsTold(),
): Promise<void> {
  const skipped = await parts.queue.codecBlocked?.(codecs, SKIPS_PER_LOOK);
  if (skipped === undefined) return;
  if (skipped.count === 0) {
    told.roots = new Set();
    told.count = 0;
    return;
  }
  const now = parts.clock.now().getTime();
  const known = told.roots;
  const keyOf = (row: { readonly tenantId: string; readonly executionId: string }): string =>
    `${row.tenantId}/${row.executionId}`;
  told.roots = new Set(skipped.rows.map(keyOf));
  const fresh = skipped.rows.filter((row) => !known.has(keyOf(row)));
  // a new root's entry says the count itself
  if (fresh.length > 0) told.count = skipped.count;
  else countLogged(parts, skipped.count, told);
  for (const row of fresh) {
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
