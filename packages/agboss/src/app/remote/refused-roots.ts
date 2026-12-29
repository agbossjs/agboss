import type { Clock } from "../../infrastructure/clock.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RefusedRoot } from "../../infrastructure/root-claim.js";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import { isOpenRoot } from "../../infrastructure/root-queue-results.js";
import { WakeRefusalReason } from "../../infrastructure/wake-refusals.js";
import type { PayloadCodec } from "../../storage/payload-codec.js";
import { minutes, ms, seconds, type Milliseconds } from "../../units/index.js";
import { leaseReleases, untilAborted } from "../lease-releases.js";

/** The pauses between two tries of a root: the first, doubled at each further try up to the last. */
interface Pauses {
  readonly first: Milliseconds;
  readonly most: Milliseconds;
}
/** Of one this instance cannot run: never for good, for the cause may pass (memory that was short, a store of keys that was away). */
const REFUSED: Pauses = { first: seconds(1), most: minutes(4) };
/** Of one whose tree another holds: that lease ends at any time, and no wake-up tells of it, so a takeover waits this long at most. */
const LOCKED: Pauses = { first: seconds(1), most: seconds(4) };
/** The least time between two looks at roots whose pause is over: those due meanwhile share the next. */
const LOOK_EVERY = seconds(1);
/** How many refused roots one look reads again: the next look goes on after them. */
const PAGE = 100;

/** What the refused roots are kept, told and looked at with. */
export interface RefusedParts {
  readonly queue: Pick<
    RootExecutionQueueRepository,
    "findByTenantIdAndExecutionId" | "findOpenByThread"
  >;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  readonly codec?: Pick<PayloadCodec, "unknownWait"> | undefined;
  readonly onLeft?:
    ((root: QueuedRootExecution, reason: WakeRefusalReason) => Promise<void>) | undefined;
}

/** A root skipped here: refused, or `isLocked` by another's lease. */
interface Refusal {
  readonly root: RefusedRoot;
  readonly thread: QueuedRootsOfThread;
  readonly queuedAt: number;
  readonly isLocked: boolean;
  readonly isTold: boolean;
  readonly tries: number;
  /** When the root may be claimed again (ms). */
  readonly againAt: number;
  /** Aborted when the skip is over or another takes its place: nothing watches the root's lease then. */
  readonly over: AbortController;
}

/** Whether `row` is still open as it was when it was refused, not queued anew under the same id. */
const isSameWait = (row: QueuedRootExecution, { queuedAt }: Refusal): boolean =>
  row.erased !== true && isOpenRoot(row) && row.queuedAt.getTime() === queuedAt;

/**
 * The queued roots this instance claimed and cannot run now (#1609): it cannot open the payload, does not have the workflow, or another holds
 * the lease of the tree. The row goes back to the queue at once, where it takes no place of its tenant's cap and any other instance
 * finds it, and this instance's claims skip it for a pause that grows: it is the longest waiting, so they would meet it again and again,
 * and nothing behind it would run. A refusal is this instance's word alone, and may be wrong a moment later: it ends no root, and no skip
 * is for good. The later roots of its thread are skipped with it as far as it goes: they may run while it is being tried, so no order is kept.
 */
export class RefusedRoots {
  readonly #skips = new Map<string, Refusal>();
  /** The one wait for the next pause to end: until when (ms), and what ends it for an earlier one. */
  #wait: { readonly until: number; readonly over: AbortController } | undefined;
  #lookedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly parts: RefusedParts,
    private readonly stopped: AbortSignal,
    private readonly look: () => void,
  ) {}

  /** What a claim made now skips. */
  current(): readonly RefusedRoot[] {
    const now = this.#now();
    return [...this.#skips.values()].filter(({ againAt }) => now < againAt).map(({ root }) => root);
  }

  /** The known refused roots, by when they were queued (ms); a locked one is not refused. */
  get since(): readonly number[] {
    return this.#refused().map(({ queuedAt }) => queuedAt);
  }

  /** How many queued roots wait behind a refused one of their thread, refused themselves or not counted; `enough`: when to stop counting. */
  async behind(enough: number): Promise<number> {
    const first = new Map<string, Refusal>();
    for (const refusal of this.#refused()) {
      const { tenantId, threadId, workflow, ownerId } = refusal.thread;
      const key = JSON.stringify([tenantId, threadId, workflow, ownerId]);
      const known = first.get(key);
      if (known === undefined || refusal.queuedAt < known.queuedAt) first.set(key, refusal);
    }
    let count = 0;
    for (const { thread, queuedAt } of first.values()) {
      if (count >= enough) break;
      const rows = await this.parts.queue.findOpenByThread(thread);
      count += rows.filter(
        (row) =>
          row.status === ExecutionRecordStatus.Queued &&
          row.queuedAt.getTime() >= queuedAt &&
          this.#skips.get(treeKeyOf(row.tenantId, row.executionId))?.isLocked !== false,
      ).length;
    }
    return count;
  }

  /** Skips `row`, which this instance cannot run for the reason `text` says; told once. */
  refuse(row: QueuedRootExecution, text: string): void {
    const { isTold } = this.#skip(row, false);
    if (isTold) return;
    const { tenantId, executionId } = row;
    this.parts.log.warn(
      "root-queue.refused",
      `${text}: root ${executionId} is left to an instance that can run it, and tried again here less and less often; cancel it if there is none`,
      { executionId, tenantId },
    );
  }

  /** Skips `row` for a short pause, or until its tree's lease is released in this process; then this instance looks again. What ends it at once. */
  lock(row: QueuedRootExecution): () => void {
    const key = treeKeyOf(row.tenantId, row.executionId);
    const { over } = this.#skip(row, true);
    const unlock = (): void => {
      if (over.signal.aborted) return;
      this.forget(key);
      this.look();
    };
    const watch = leaseReleases.watch(key);
    void watch.wait(untilAborted, AbortSignal.any([this.stopped, over.signal])).then(() => {
      watch.close();
      if (!this.stopped.aborted) unlock();
    });
    return unlock;
  }

  /** The root `key` is skipped no more, and its tries begin anew. */
  forget(key: string): void {
    this.#skips.get(key)?.over.abort();
    this.#skips.delete(key);
  }

  #now(): number {
    return this.parts.clock.now().getTime();
  }

  #refused(): readonly Refusal[] {
    return [...this.#skips.values()].filter(({ isLocked }) => !isLocked);
  }

  /** Skips `row` for the next of its pauses. What was kept of it before the skip says whether it was told. */
  #skip(row: QueuedRootExecution, isLocked: boolean): Refusal {
    const { tenantId, executionId, threadId, workflow, ownerId } = row;
    const key = treeKeyOf(tenantId, executionId);
    const queuedAt = row.queuedAt.getTime();
    const known = this.#skips.get(key);
    const before = known?.queuedAt === queuedAt ? known : undefined;
    known?.over.abort();
    const tries = before?.isLocked === isLocked ? before.tries + 1 : 1;
    const isTold = before?.isTold ?? false;
    const skip: Refusal = {
      ...{ root: { tenantId, executionId }, queuedAt, isLocked, tries },
      thread: { tenantId, threadId, workflow, ownerId },
      isTold: isTold || !isLocked,
      againAt: this.#againAt(queuedAt, tries, isLocked ? LOCKED : REFUSED),
      over: new AbortController(),
    };
    this.#skips.set(key, skip);
    this.#lookAt(skip.againAt);
    return { ...skip, isTold };
  }

  #againAt(queuedAt: number, tries: number, { first, most }: Pauses): number {
    const now = this.#now();
    const at = now + Math.min(first * 2 ** (tries - 1), most);
    // a payload no decoder here reads ends its root once the row has waited `unknownCodecWait` (#1689): it is claimed again then
    const codecOverAt = queuedAt + (this.parts.codec?.unknownWait ?? 0);
    return now < codecOverAt ? Math.min(at, codecOverAt) : at;
  }

  /** Looks once at `at` (ms), or a second after the last such look: one wait for all the roots, whatever their number. */
  #lookAt(at: number): void {
    const until = Math.max(at, this.#lookedAt + LOOK_EVERY);
    if (this.stopped.aborted || (this.#wait !== undefined && this.#wait.until <= until)) return;
    this.#wait?.over.abort();
    const over = new AbortController();
    this.#wait = { until, over };
    void this.parts.clock
      .sleep(ms(until - this.#now()), AbortSignal.any([this.stopped, over.signal]))
      .then(() => {
        if (!this.stopped.aborted && !over.signal.aborted) this.#pausesOver();
      });
  }

  #pausesOver(): void {
    const now = this.#now();
    this.#wait = undefined;
    this.#lookedAt = now;
    let next = Number.POSITIVE_INFINITY;
    for (const { againAt, over } of this.#skips.values())
      if (againAt <= now) over.abort();
      else next = Math.min(next, againAt);
    if (next < Number.POSITIVE_INFINITY) this.#lookAt(next);
    this.look();
  }

  /**
   * Reads a page of the refused roots again: one that is over, or was queued anew, is forgotten; of one that still waits `onLeft` is told
   * again, for its refusal wakes no pool for a limited time only (#786). A store that fails is told, and asked at the next look.
   */
  async review(): Promise<void> {
    try {
      for (const [key, refusal] of [...this.#skips].slice(0, PAGE)) {
        const { tenantId, executionId } = refusal.root;
        // to the end of the list first: the next look goes on with the others, also after one that cannot be read
        this.#skips.delete(key);
        this.#skips.set(key, refusal);
        const row = await this.parts.queue.findByTenantIdAndExecutionId(tenantId, executionId);
        // skipped anew meanwhile: that one is not judged by what was read before it
        if (this.#skips.get(key) !== refusal) continue;
        if (row === undefined || !isSameWait(row, refusal)) this.forget(key);
        else await this.#leftAgain(row, refusal);
      }
    } catch (error) {
      this.parts.log.warn(
        "root-queue.failed",
        `the refused roots could not be looked at: ${String(error)}`,
        {},
      );
    }
  }

  async #leftAgain(row: QueuedRootExecution, { isLocked }: Refusal): Promise<void> {
    if (row.status === ExecutionRecordStatus.Queued && !isLocked)
      await this.parts.onLeft?.(row, WakeRefusalReason.Blocked);
  }
}
