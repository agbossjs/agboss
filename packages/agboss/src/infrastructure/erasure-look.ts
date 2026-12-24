import type { Milliseconds } from "../units/index.js";
import type { Clock } from "./clock.js";

/** What a look of the recovery sweep at the erasures nobody runs is told, and tells. */
export interface ErasureLook {
  /** Told, per job it could not finish, in words; `about` is the job and the kind of failure, the same at every look. */
  readonly onFailure: (text: string, about: string) => void;
  /** Whether the instance stops: no further job is begun then. */
  readonly isStopped: () => boolean;
}

/** What the recovery sweep calls to finish the erasures nobody runs: the number it took. */
export type ErasureResume = (look: ErasureLook) => Promise<number>;

/**
 * One instance's looks at the unfinished erasures (#1471, #1400), beside its recoveries: one at a time, and each waited for up to
 * a time limit, so no crashed run waits for a long one.
 */
export class ErasureLooks {
  #erasing: Promise<void> | undefined;

  constructor(
    private readonly parts: {
      readonly resume: ErasureResume;
      readonly lookTimeout: Milliseconds;
      readonly clock: Pick<Clock, "sleep">;
      readonly failed: (text: string, about?: string) => void;
    },
  ) {}

  /** A look, waited for up to its time limit; past it the erasures go on, and no other look at them starts until they end. */
  async look(stopped: AbortSignal): Promise<void> {
    if (this.#erasing !== undefined || stopped.aborted) return;
    const hasEnded = new AbortController();
    this.#erasing = this.#finish(stopped).finally(() => {
      this.#erasing = undefined;
      hasEnded.abort();
    });
    const { clock, lookTimeout } = this.parts;
    await clock.sleep(lookTimeout, AbortSignal.any([hasEnded.signal, stopped]));
  }

  /** The look at work has ended. */
  async settled(): Promise<void> {
    await this.#erasing;
  }

  /** The unfinished erasures taken and finished; a failure is told and asked again at the next look. */
  async #finish(stopped: AbortSignal): Promise<void> {
    const { resume, failed } = this.parts;
    try {
      await resume({ onFailure: failed, isStopped: () => stopped.aborted });
    } catch (error) {
      failed(`recovery could not finish an unfinished erasure: ${String(error)}`);
    }
  }
}
