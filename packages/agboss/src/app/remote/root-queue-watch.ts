import { AsyncResource } from "node:async_hooks";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { ChildQueueWatch, type WatchableQueue } from "./child-queue-watch.js";

/**
 * What wakes the root claims of one instance between two sweeps (#1865): a root queued in this process, at once and whatever
 * the store offers — SQLite's poll sees the commits of other connections only, and a store may have no watch at all — and the
 * store's own watch, for the roots other processes queue. Both are hints: the woken claim still has to claim a row.
 *
 * Both call back inside the call that queued a root. The claim runs in the context the workers started in, never in that
 * call's: a root it takes, and every later one of the same look, may be another tenant's.
 */
export class RootQueueWatch extends ChildQueueWatch {
  readonly #unsubscribe: () => void;

  constructor(queue: WatchableQueue, onQueued: () => void, log: FrameworkLog) {
    const wake = AsyncResource.bind(onQueued);
    super(queue, wake, log, "root");
    this.#unsubscribe = remoteChildSignals.onRootQueued(wake);
  }

  override close(): Promise<void> {
    this.#unsubscribe();
    return super.close();
  }
}
