import type { ErasureJob, ErasureStatus } from "../infrastructure/execution-erasure.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { Progress } from "./erase-report.js";
import { ErasureError } from "./erase-scope.js";
import { save, type EraseSurface } from "./erase-surface.js";

/** How often a runner renews its lease while it goes over the trees: well below `RUNNER_LEASE`, with room for a call that hangs to its bound. */
const RENEW_EVERY: Milliseconds = seconds(10);

/**
 * The runner lease of a job while it cancels, waits and marks (#1471): renewed with the progress as it was, so a long drain
 * or calls that hang do not lose it. A runner whose lease is gone (taken over, called off) stops at its next renewal.
 */
export class RunnerLease {
  #renewedAt: number;

  constructor(
    private readonly surface: EraseSurface,
    private readonly job: ErasureJob,
    private readonly kept: { readonly status: ErasureStatus; readonly progress: Progress },
  ) {
    this.#renewedAt = this.#now();
  }

  /** Asked before each tree: renews when it is time to. */
  async renewed(): Promise<void> {
    const now = this.#now();
    if (now - this.#renewedAt < RENEW_EVERY) return;
    try {
      await save(this.surface, this.job, this.kept.status, this.kept.progress);
    } catch (error) {
      // refused: another runner has the job. A store that only failed is asked again before the next tree
      if (error instanceof ErasureError) throw error;
      return;
    }
    this.#renewedAt = now;
  }

  #now(): number {
    return this.surface.clock.now().getTime();
  }
}
