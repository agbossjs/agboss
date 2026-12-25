import type { ChildExecutionQueueWatch } from "../infrastructure/answer-watch.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { InstanceParts } from "./instance-parts.js";
import { SWEEP_EVERY, type RecoverySweep } from "../infrastructure/recovery.js";

/**
 * The store's word that an answer waits (#1614): an instance that runs the background is told which tree has an answer
 * recorded on another instance, and its sweep looks at that one tree now instead of within `SWEEP_EVERY`. Only a hint: the
 * sweep checks the tree, the build, the free step slots and the lease as it does at its own look, and what a signal misses — a
 * watch not open yet, or broken — is the sweep's.
 */
export interface AnsweredWatchParts {
  readonly pauses: Pick<PausedExecutionRepository, "watchAnswered">;
  readonly hear: RecoverySweep["hear"];
  readonly clock: Pick<Clock, "sleep">;
  readonly log: Pick<FrameworkLog, "warn">;
  /** Told once, when the watch opened, did not open, or the store has none: the sweep's first look waits for it. */
  readonly onTried?: (() => void) | undefined;
}

/** What tells the sweep, which is started first, that the watch was tried. */
export function watchTriedOf(): { readonly tried: Promise<void>; readonly onTried: () => void } {
  let onTried = (): void => undefined;
  const tried = new Promise<void>((resolve) => {
    onTried = resolve;
  });
  return {
    tried,
    onTried: () => {
      onTried();
    },
  };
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
    const { pauses, hear, clock } = this.parts;
    const { signal } = this.#stopped;
    while (pauses.watchAnswered !== undefined && !signal.aborted) {
      try {
        const watch = await pauses.watchAnswered(
          (root) => {
            if (!signal.aborted) hear(root);
          },
          (error) => {
            this.#warn(
              "the watch of recorded answers broke (the store opens it again; answers recorded meanwhile are continued at the sweep)",
              error,
            );
          },
        );
        this.parts.onTried?.();
        return watch;
      } catch (error) {
        this.parts.onTried?.();
        this.#warn(
          "the watch of recorded answers did not open (an answer recorded elsewhere is continued at the sweep)",
          error,
        );
        await clock.sleep(SWEEP_EVERY, signal);
      }
    }
    this.parts.onTried?.();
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
  sweep: Pick<RecoverySweep, "hear">,
  onTried?: () => void,
): ReturnType<typeof startAnsweredWatch> =>
  startAnsweredWatch({
    pauses: infrastructure.pausedExecutions,
    hear: (root) => {
      sweep.hear(root);
    },
    clock: infrastructure.clock,
    log,
    onTried,
  });
