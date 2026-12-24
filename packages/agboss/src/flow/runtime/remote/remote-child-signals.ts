import { AsyncLocalStorage } from "node:async_hooks";
import { treeKeyOf } from "../../../infrastructure/in-memory-database.js";
import type { QueuedChildExecution } from "../../../infrastructure/child-execution-queue.repository.js";

/**
 * Hints between the instances of this process (#333 PR 2, PR 4), like `lease-releases.ts`: a queued
 * child wakes the claimers at once, a `Running` child seen by a waiting parent lets a live worker
 * reclaim it once its lease in `ExecutionLeaseRepository` is free, and an ended or paused child
 * wakes the parent waiting for it; a queued root wakes the root claims (#1865). Only hints: a woken claimer still has to claim the row, a
 * reclaimer still has to take the child's lease, a woken parent still reads the row.
 *
 * The hints are the process's — except inside an eval attempt (#884, `inOwnChildSignals`): every attempt
 * has hints of its own, so with `--concurrency` above 1 a child queued in one attempt never wakes the
 * claimers of another.
 */

/** A parent's watch on one child, opened before it reads the row so no end is missed. */
export interface ChildEndWatch {
  /** Aborted when the child ends in this process. */
  readonly signal: AbortSignal;
  close(): void;
}

/** One set of hints: the claimers, the reclaimers, the children being claimed and the parents waiting. */
class ChildSignals {
  readonly #claimers = new Set<() => void>();
  readonly #rootClaimers = new Set<() => void>();
  readonly #reclaimers = new Set<(row: QueuedChildExecution) => void>();
  readonly #claiming = new Set<string>();
  readonly #waiting = new Map<string, Set<AbortController>>();
  readonly #waitingParents = new Map<string, object>();

  onQueued(claim: () => void): () => void {
    this.#claimers.add(claim);
    return () => {
      this.#claimers.delete(claim);
    };
  }

  queued(exclude?: () => void): void {
    for (const claim of [...this.#claimers]) if (claim !== exclude) claim();
  }

  onRootQueued(claim: () => void): () => void {
    this.#rootClaimers.add(claim);
    return () => {
      this.#rootClaimers.delete(claim);
    };
  }

  rootQueued(): void {
    for (const claim of [...this.#rootClaimers]) claim();
  }

  onRunning(reclaim: (row: QueuedChildExecution) => void): () => void {
    this.#reclaimers.add(reclaim);
    return () => {
      this.#reclaimers.delete(reclaim);
    };
  }

  running(row: QueuedChildExecution): void {
    for (const reclaim of [...this.#reclaimers]) reclaim(row);
  }

  enterClaim(key: string): () => void {
    this.#claiming.add(key);
    return () => {
      this.#claiming.delete(key);
    };
  }

  isClaiming(key: string): boolean {
    return this.#claiming.has(key);
  }

  parentWaits(key: string, holder: object, isWaiting: boolean): void {
    if (isWaiting) this.#waitingParents.set(key, holder);
    else if (this.#waitingParents.get(key) === holder) this.#waitingParents.delete(key);
  }

  isParentWaiting(key: string): boolean {
    return this.#waitingParents.has(key);
  }

  watchEnd(key: string): ChildEndWatch {
    const woken = new AbortController();
    const forKey = this.#waiting.get(key) ?? new Set<AbortController>();
    forKey.add(woken);
    this.#waiting.set(key, forKey);
    return {
      signal: woken.signal,
      close: () => {
        forKey.delete(woken);
        if (forKey.size === 0 && this.#waiting.get(key) === forKey) this.#waiting.delete(key);
      },
    };
  }

  ended(key: string): void {
    this.#waiting.get(key)?.forEach((watcher) => {
      watcher.abort();
    });
  }
}

const processSignals = new ChildSignals();
const scoped = new AsyncLocalStorage<ChildSignals>();

/** The hints of the code that is running: its attempt's, else the process's. */
const current = (): ChildSignals => scoped.getStore() ?? processSignals;

/** Runs `body` — and everything it starts — on hints of its own (an eval attempt, #884). */
export function inOwnChildSignals<T>(body: () => Promise<T>): Promise<T> {
  return scoped.run(new ChildSignals(), body);
}

export const remoteChildSignals = {
  /** Calls `claim` whenever a child is queued in this process; returns how to stop. */
  onQueued(claim: () => void): () => void {
    return current().onQueued(claim);
  },

  /** A child was queued: every claimer of this process (except `exclude`, if given) looks now. */
  queued(exclude?: () => void): void {
    current().queued(exclude);
  },

  /** Calls `claim` whenever a root is queued in this process (#1865); returns how to stop. */
  onRootQueued(claim: () => void): () => void {
    return current().onRootQueued(claim);
  },

  /** A root was queued, its row committed: every root claim of this process looks now. */
  rootQueued(): void {
    current().rootQueued();
  },

  /** Calls `reclaim` when a waiting parent sees a `Running` child row (#333 PR 4). */
  onRunning(reclaim: (row: QueuedChildExecution) => void): () => void {
    return current().onRunning(reclaim);
  },

  /** A waiting parent saw `row` `Running`: a live worker reclaims it if its lease is free. */
  running(row: QueuedChildExecution): void {
    current().running(row);
  },

  /** Marks `key` while its claimer acquires its initial lease; returns how to unmark. */
  enterClaim(key: string): () => void {
    return current().enterClaim(key);
  },

  /** Whether a claimer in this process is acquiring `key`'s initial lease right now. */
  isClaiming(key: string): boolean {
    return current().isClaiming(key);
  },

  /**
   * The run of `key` (a root's or a child's lease) only waits for its remote children, or goes on (#1616), as `holder` — the holder of
   * its lease — says: one that lost the lease ends no wait of the next.
   */
  parentWaits(key: string, holder: object, isWaiting: boolean): void {
    current().parentWaits(key, holder, isWaiting);
  },

  /** What `holder`, the holder of a tree's lease, says of its wait (`parentWaits`): over by itself once the lease is `lost`. */
  waitOf(
    holder: { readonly tenantId: string; readonly rootExecutionId: string },
    lost: AbortSignal,
  ): (isWaiting: boolean) => void {
    const waits = (isWaiting: boolean): void => {
      const key = treeKeyOf(holder.tenantId, holder.rootExecutionId);
      current().parentWaits(key, holder, isWaiting);
    };
    lost.addEventListener("abort", () => {
      waits(false);
    });
    return waits;
  },

  /** Whether the run of `key` only waits for its remote children, in this process (#1616): it is not at work. */
  isParentWaiting(key: string): boolean {
    return current().isParentWaiting(key);
  },

  watchEnd(key: string): ChildEndWatch {
    return current().watchEnd(key);
  },

  /** The child `key` ended (or paused / released its lease): its parent reads its row now. */
  ended(key: string): void {
    current().ended(key);
  },
};
