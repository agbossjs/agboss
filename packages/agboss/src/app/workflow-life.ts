import type { ApplicationStoppingError } from "../core/errors.js";
import type { AppDeps } from "./app-deps.js";
import { LiveRuns } from "./live-runs.js";

/**
 * What the runs of one workflow share, over whichever deps they run (#1621: a fork's overrides are deps of their own):
 * which are live, and whether the app is closed.
 */
export class WorkflowLife {
  readonly live = new LiveRuns();
  #isClosed = false;
  #isReleased = false;

  /** From `app.close()` on, no new execution is accepted. */
  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** Closes the deps once, after the running executions. */
  async close(deps: Pick<AppDeps, "close">): Promise<void> {
    this.#isClosed = true;
    if (this.#isReleased) return;
    this.#isReleased = true;
    await deps.close(() => this.live.settledByStop());
  }

  /** The parts of an instance's graceful stop. */
  readonly stopCalls = {
    refuse: (deadline: AbortSignal): void => {
      this.#isClosed = true;
      this.live.stopBy(deadline);
    },
    settled: (): Promise<void> => this.live.settled(),
    interrupt: (reason: ApplicationStoppingError): void => {
      this.live.interrupt(reason);
    },
    interruption: this.live.interruption,
  };
}
