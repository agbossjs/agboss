import { AsyncLocalStorage } from "node:async_hooks";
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

/** What a waiting parent's look at a `Running` child asks of a worker; `isAnew`: its first since it waits, or since its tree went on. */
type Reclaim = (row: QueuedChildExecution, isAnew: boolean) => void;
/** Told when the run of `key` begins to wait for its remote children, and when it goes on. */
export type ParentWaitListener = (key: string, isWaiting: boolean) => void;

/** One set of hints: the claimers, the reclaimers, the children being claimed and the parents waiting. */
class ChildSignals {
  readonly #claimers = new Set<() => void>();
  readonly #rootClaimers = new Set<() => void>();
  readonly #reclaimers = new Set<Reclaim>();
  readonly #claiming = new Set<string>();
  readonly #waiting = new Map<string, Set<AbortController>>();
  readonly #waitingParents = new Map<string, object>();
  readonly #placeLooks = new Set<() => void>();
  readonly #waitListeners = new Set<ParentWaitListener>();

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

  onRunning(reclaim: Reclaim): () => void {
    this.#reclaimers.add(reclaim);
    return () => {
      this.#reclaimers.delete(reclaim);
    };
  }

  running(row: QueuedChildExecution, isAnew: boolean): void {
    for (const reclaim of [...this.#reclaimers]) reclaim(row, isAnew);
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
    const was = this.#waitingParents.has(key);
    if (isWaiting) this.#waitingParents.set(key, holder);
    else if (this.#waitingParents.get(key) === holder) this.#waitingParents.delete(key);
    if (this.#waitingParents.has(key) === was) return;
    for (const listener of [...this.#waitListeners]) listener(key, isWaiting);
  }

  onParentWaits(listener: ParentWaitListener): () => void {
    this.#waitListeners.add(listener);
    return () => {
      this.#waitListeners.delete(listener);
    };
  }

  isParentWaiting(key: string): boolean {
    return this.#waitingParents.has(key);
  }

  onPlaceFreed(look: () => void): () => void {
    this.#placeLooks.add(look);
    return () => {
      this.#placeLooks.delete(look);
    };
  }

  placeFreed(): void {
    for (const look of [...this.#placeLooks]) look();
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
  onRunning(reclaim: Reclaim): () => void {
    return current().onRunning(reclaim);
  },

  /** A waiting parent saw `row` `Running`: a live worker reclaims it if its lease is free, at once when it `isAnew` (#1859). */
  running(row: QueuedChildExecution, isAnew = false): void {
    current().running(row, isAnew);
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

  /** Whether the run of `key` only waits for its remote children, in this process (#1616): it is not at work. */
  isParentWaiting(key: string): boolean {
    return current().isParentWaiting(key);
  },

  /** Calls `listener` whenever a run begins to wait for its remote children or goes on; returns how to stop. */
  onParentWaits(listener: ParentWaitListener): () => void {
    return current().onParentWaits(listener);
  },

  /** Calls `look` when a place under a tenant's cap may be free (#1616); returns how to stop. */
  onPlaceFreed(look: () => void): () => void {
    return current().onPlaceFreed(look);
  },

  /** A claim ended, or a parent waits for its children: a row a tenant's cap held may be claimed now (#1616). */
  placeFreed(): void {
    current().placeFreed();
  },

  watchEnd(key: string): ChildEndWatch {
    return current().watchEnd(key);
  },

  /** The child `key` ended (or paused / released its lease): its parent reads its row now. */
  ended(key: string): void {
    current().ended(key);
  },
};
