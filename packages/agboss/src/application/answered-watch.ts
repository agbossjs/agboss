import type { ChildExecutionQueueWatch } from "../infrastructure/answer-watch.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { InstanceParts } from "./graceful-stop.js";
import { SWEEP_EVERY, type RecoverySweep } from "../infrastructure/recovery.js";

/**
 * The store's word that an answer waits (#1614): an instance that runs the background is told which tree has an answer
 * recorded on another instance, and its sweep looks at that one tree now instead of within `SWEEP_EVERY`. Only a hint: the
 * sweep checks the tree, the build, the free step slots and the lease as it does at its own look, and what a signal misses — a
 * watch not open yet, or broken — is the sweep's.
 */
export interface AnsweredWatchParts {
  readonly pauses: Pick<PausedExecutionRepository, "watchAnswered">;
  readonly wake: RecoverySweep["wake"];
  readonly clock: Pick<Clock, "sleep">;
  readonly log: Pick<FrameworkLog, "warn">;
}

const CODE = "answers.watch-failed";

class AnsweredWatch {
  readonly #stopped = new AbortController();
  readonly #opened: Promise<ChildExecutionQueueWatch | undefined>;

  constructor(private readonly parts: AnsweredWatchParts) {
    this.#opened = this.#open();
  }

  /** Closes the watch, one that is still opening included; a signal that comes later wakes nothing. */
  async stop(): Promise<void> {
    this.#stopped.abort();
    const watch = await this.#opened;
    try {
      await watch?.close();
    } catch (error) {
      this.#warn("the watch of recorded answers did not close", error);
    }
  }

  /** The watch, asked for again at each sweep's time while it does not open; `undefined`: the store has none, or stopped. */
  async #open(): Promise<ChildExecutionQueueWatch | undefined> {
    const { pauses, wake, clock } = this.parts;
    const { signal } = this.#stopped;
    while (pauses.watchAnswered !== undefined && !signal.aborted) {
      try {
        return await pauses.watchAnswered(
          (root) => {
            if (!signal.aborted) wake(root);
          },
          (error) => {
            this.#warn(
              "the watch of recorded answers broke (the store opens it again; answers recorded meanwhile are continued at the sweep)",
              error,
            );
          },
        );
      } catch (error) {
        this.#warn(
          "the watch of recorded answers did not open (an answer recorded elsewhere is continued at the sweep)",
          error,
        );
        await clock.sleep(SWEEP_EVERY, signal);
      }
    }
    return undefined;
  }

  #warn(text: string, error: unknown): void {
    this.parts.log.warn(CODE, `${text}: ${String(error)}`, {});
  }
}

/** Opens the instance's watch of recorded answers; `stop()` closes it. */
export const startAnsweredWatch = (
  parts: AnsweredWatchParts,
): { readonly stop: () => Promise<void> } => new AnsweredWatch(parts);

/** The watch of an instance: what it hears goes to its sweep. */
export const answeredWatchOf = (
  { infrastructure, log }: Pick<InstanceParts, "infrastructure" | "log">,
  sweep: Pick<RecoverySweep, "wake">,
): ReturnType<typeof startAnsweredWatch> =>
  startAnsweredWatch({
    pauses: infrastructure.pausedExecutions,
    wake: (root) => {
      sweep.wake(root);
    },
    clock: infrastructure.clock,
    log,
  });
