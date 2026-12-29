import type { Clock } from "../../infrastructure/clock.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RefusedRoot } from "../../infrastructure/root-claim.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import { isOpenRoot } from "../../infrastructure/root-queue-results.js";
import { WakeRefusalReason } from "../../infrastructure/wake-refusals.js";
import type { PayloadCodec } from "../../storage/payload-codec.js";
import { seconds } from "../../units/index.js";
import { leaseReleases } from "../lease-releases.js";

/** How long a root whose tree another holds is skipped: its lease ends at any time, and no wake-up tells of it. */
const LOCKED_FOR = seconds(1);
/** How many refused roots one look reads again: the next look goes on after them. */
const PAGE = 100;

/** What the refused roots are kept, told and looked at with. */
export interface RefusedParts {
  readonly queue: Pick<RootExecutionQueueRepository, "findByTenantIdAndExecutionId">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  readonly codec?: Pick<PayloadCodec, "unknownWait"> | undefined;
  readonly onLeft?:
    ((root: QueuedRootExecution, reason: WakeRefusalReason) => Promise<void>) | undefined;
}

interface Refusal {
  readonly root: RefusedRoot;
  readonly queuedAt: number;
  /** When the root is claimed once more (ms). */
  readonly againAt: number;
}

/** Whether `row` is still open as it was when it was refused, not queued anew under the same id. */
const isSameWait = (row: QueuedRootExecution, { queuedAt }: Refusal): boolean =>
  row.erased !== true && isOpenRoot(row) && row.queuedAt.getTime() === queuedAt;

/**
 * The queued roots this instance claimed and cannot run (#1609): it cannot open the payload, does not have the workflow, or another holds
 * the lease of the tree. The row goes back to the queue at once, where it takes no place of its tenant's cap and any other instance
 * finds it, and this instance's claims skip it: it is the longest waiting, so they would meet it again and again, and nothing behind it
 * would run. A refusal is this instance's word alone, so it ends no root: one that nobody can run waits until it is cancelled.
 */
export class RefusedRoots {
  readonly #refused = new Map<string, Refusal>();
  readonly #locked = new Map<string, RefusedRoot>();

  constructor(
    private readonly parts: RefusedParts,
    private readonly stopped: AbortSignal,
    private readonly look: () => void,
  ) {}

  /** What a claim made now skips. */
  current(): readonly RefusedRoot[] {
    const now = this.parts.clock.now().getTime();
    const refused = [...this.#refused.values()].filter(({ againAt }) => now < againAt);
    return [...refused.map(({ root }) => root), ...this.#locked.values()];
  }

  /** The known refused roots, by when they were queued (ms). */
  get since(): readonly number[] {
    return [...this.#refused.values()].map(({ queuedAt }) => queuedAt);
  }

  /** Skips `row`, which this instance cannot run for the reason `text` says; told once. */
  refuse(row: QueuedRootExecution, text: string): void {
    const { tenantId, executionId, threadId } = row;
    const key = treeKeyOf(tenantId, executionId);
    const isKnown = this.#refused.has(key);
    const queuedAt = row.queuedAt.getTime();
    // a payload no decoder here reads ends its root once the row has waited `unknownCodecWait` (#1689): it is claimed once more then
    const codecOverAt = queuedAt + (this.parts.codec?.unknownWait ?? 0);
    const againAt =
      this.parts.clock.now().getTime() < codecOverAt ? codecOverAt : Number.POSITIVE_INFINITY;
    this.#refused.set(key, { root: { tenantId, executionId }, queuedAt, againAt });
    if (isKnown) return;
    this.parts.log.warn(
      "root-queue.refused",
      `${text}: root ${executionId} is left to an instance that can run it, and later roots of thread ${threadId} wait behind it; cancel it if there is none`,
      { executionId, tenantId },
    );
  }

  /** Skips `row` for a second, or until its tree's lease is released in this process; then this instance looks again. What ends it at once. */
  lock({ tenantId, executionId }: QueuedRootExecution): () => void {
    const key = treeKeyOf(tenantId, executionId);
    this.#locked.set(key, { tenantId, executionId });
    const watch = leaseReleases.watch(key);
    const unlocked = new AbortController();
    void watch
      .wait(
        (waiting) => this.parts.clock.sleep(LOCKED_FOR, waiting),
        AbortSignal.any([this.stopped, unlocked.signal]),
      )
      .finally(() => {
        watch.close();
        this.#locked.delete(key);
        this.look();
      });
    return () => {
      unlocked.abort();
    };
  }

  /**
   * Reads a page of the refused roots again: one that is over, or was queued anew, is forgotten; of one that still waits `onLeft` is told
   * again, for its refusal wakes no pool for a limited time only (#786). A store that fails is told, and asked at the next look.
   */
  async review(): Promise<void> {
    try {
      for (const [key, refusal] of [...this.#refused].slice(0, PAGE)) {
        const { tenantId, executionId } = refusal.root;
        // to the end of the list first: the next look goes on with the others, also after one that cannot be read
        this.#refused.delete(key);
        this.#refused.set(key, refusal);
        const row = await this.parts.queue.findByTenantIdAndExecutionId(tenantId, executionId);
        if (row === undefined || !isSameWait(row, refusal)) this.#refused.delete(key);
        else if (row.status === ExecutionRecordStatus.Queued)
          await this.parts.onLeft?.(row, WakeRefusalReason.Blocked);
      }
    } catch (error) {
      this.parts.log.warn(
        "root-queue.failed",
        `the refused roots could not be looked at: ${String(error)}`,
        {},
      );
    }
  }
}
