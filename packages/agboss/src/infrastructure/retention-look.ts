import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { FailedRemoval } from "./problem-log.js";
import { lazyLoad } from "./clock.js";
import type { RetentionSources } from "./retention-sweep.js";

/** What a look at the old rows needs: the stores and their retention, and the observers told of it. */
export interface RetentionLookSources extends RetentionSources {
  readonly observer?: Pick<ExecutionObserverManager, "onTtlSweep"> | undefined;
}

/**
 * The removal of the rows past their retention beside the recovery sweep's looks, never in their way (#1689): it may read a
 * folder of files or a bucket, and a crashed execution must not wait for that. `failed` is told of a store that fails.
 */
export class RetentionLook {
  #atWork: Promise<void> | undefined;

  constructor(
    private readonly sources: RetentionLookSources,
    private readonly failed: (text: string, failed?: FailedRemoval) => void,
  ) {}

  /** Starts a removal, not awaited; one at a time: none is started while the last one is still at work. */
  start(): void {
    this.#atWork ??= this.#removed()
      .catch((error: unknown) => {
        this.failed(`the rows past their retention could not be removed: ${String(error)}`);
      })
      .finally(() => {
        this.#atWork = undefined;
      });
  }

  async #removed(): Promise<void> {
    const { removeAndTellExpired } = await lazyLoad(import("./retention-sweep.js"));
    await removeAndTellExpired(this.sources, this.failed);
  }

  /** The end of the removal at work: an application that lives for one look only still removes its old rows. */
  async settled(): Promise<void> {
    await this.#atWork;
  }
}
