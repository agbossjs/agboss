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

/** How many unread roots one look reads and tells: the count says how many there are in all (review 0.1.4, M-1). */
export const SKIPS_PER_LOOK = 10;

/** What a worker told of its skips: each root once, and their number again when it doubled. */
export class SkipsTold {
  /** The unread roots of the last look that were told: one that is read no more is forgotten. */
  roots: ReadonlySet<string> = new Set();
  /** The number of skipped roots the log last said, or fewer when it went down since. */
  count = 0;
}

/** The queued roots a look passed over for their codec: how many in all, and when each unread one it read was queued (ms). */
export interface SkippedRoots {
  readonly count: number;
  readonly unreadSince: readonly number[];
  /** How many more wait behind a refused root of their thread (#1609), counted up to `enough`: read only before a warning. */
  readonly behind?: (enough: number) => Promise<number>;
}

export const NONE_SKIPPED: SkippedRoots = { count: 0, unreadSince: [] };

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
 * `codecBlocked` skips nothing by codec, and there is nothing to tell. What was skipped.
 */
export async function skipsLogged(
  parts: SkipParts,
  codecs: RootClaimCodecs | undefined,
  told = new SkipsTold(),
): Promise<SkippedRoots> {
  if (codecs === undefined) return NONE_SKIPPED;
  // oldest first: a root that waits longest of all is among the first few
  const skipped = await parts.queue.codecBlocked?.(codecs, SKIPS_PER_LOOK);
  if (skipped === undefined) return NONE_SKIPPED;
  if (skipped.count === 0) {
    told.roots = new Set();
    told.count = 0;
    return NONE_SKIPPED;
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
  return { count: skipped.count, unreadSince: skipped.rows.map((row) => row.queuedAt.getTime()) };
}

/**
 * Tells of queued roots this worker's build may not start: the claim found none for it, and the same longest-waiting root is
 * there a minute later, five minutes old or more. A root queued by a newer build is one, and so is a root whose snapshot is no
 * longer stored or cannot be continued here: without a build that may start it, it waits for ever, and only the queue's age
 * grows. Said at most every ten minutes; the store is asked at most once a minute. The queue tells the age of its oldest root
 * only: when that one was passed over for its codec, the others count from the first look that saw some of them. They cannot be
 * told apart then, so different roots that wait one after the other look like one.
 */
export class BlockedRoots {
  /** The skips told: each root once, not on every empty look. */
  readonly told = new SkipsTold();
  #lookAt = Number.NEGATIVE_INFINITY;
  #oldest: number | undefined;
  /** Since when roots of other builds wait behind an older one that is passed over for its codec. */
  #hiddenSince: number | undefined;

  constructor(private readonly parts: SkipParts) {}

  /** After a claim that found nothing: `skipped` are the queued roots passed over for their codec, told of already. */
  async look(skipped: SkippedRoots): Promise<void> {
    const now = this.parts.clock.now().getTime();
    if (now < this.#lookAt) return;
    this.#lookAt = now + BLOCKED_LOOK;
    const { queued, oldestQueuedAt } = await this.parts.queue.countByStatus();
    const others = queued - skipped.count;
    const oldest = others > 0 ? this.#oldestOf(oldestQueuedAt?.getTime(), skipped, now) : undefined;
    if (oldest === undefined) this.#hiddenSince = undefined;
    const isSame = oldest !== undefined && oldest === this.#oldest;
    this.#oldest = oldest;
    if (!isSame || now - oldest < BLOCKED_AFTER) return;
    this.#lookAt = now + BLOCKED_AGAIN;
    await this.#tell(others, now - oldest, skipped);
  }

  /** Tells of the `others`, less those that wait behind a refused root of their thread. */
  async #tell(others: number, waitedMs: number, { behind }: SkippedRoots): Promise<void> {
    const blocked = others - ((await behind?.(others)) ?? 0);
    if (blocked <= 0) return;
    this.parts.log.warn(
      "root-queue.build-blocked",
      `${String(blocked)} queued roots wait that this build may not start: a newer build queued them, or the build that did left no snapshot this one can continue from — start an instance of the build that queued them, or cancel them`,
      { attributes: { blocked, waitedMs } },
    );
  }

  /** When the longest-waiting of the other roots was queued; the queue's `oldest` unless that one was passed over for its codec. */
  #oldestOf(oldest: number | undefined, { unreadSince }: SkippedRoots, now: number) {
    const isHidden = oldest !== undefined && unreadSince.includes(oldest);
    this.#hiddenSince = isHidden ? (this.#hiddenSince ?? now) : undefined;
    return isHidden ? this.#hiddenSince : oldest;
  }
}
