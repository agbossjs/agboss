import type { ChildExecutionQueueWatch, OnAnswered } from "./answer-watch.js";
import { InMemoryPausePollStore } from "./in-memory-pause-polls.js";
import type { PauseRecord } from "./pause-record.js";

/** Who is told of an answer recorded for the workers (#1614): every instance on this one in-memory store. */
export abstract class InMemoryAnswerWatchStore extends InMemoryPausePollStore {
  readonly #watchers = new Set<{ readonly tell: OnAnswered }>();

  override watchAnswered(onAnswered: OnAnswered): Promise<ChildExecutionQueueWatch> {
    const watcher = { tell: onAnswered };
    this.#watchers.add(watcher);
    return Promise.resolve({
      close: () => {
        this.#watchers.delete(watcher);
        return Promise.resolve();
      },
    });
  }

  /** Tells every open watch the two ids of the tree, never the pause's. */
  protected tellAnswered({ tenantId, rootExecutionId }: PauseRecord): void {
    for (const { tell } of [...this.#watchers]) tell({ tenantId, rootExecutionId });
  }
}
