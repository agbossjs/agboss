import type { Clock } from "../../infrastructure/clock.js";
import type { QueueWatch } from "../../flow/runtime/launch/slot-queue.js";
import { StepSlots } from "../step-slots.js";

/**
 * Whether the process of an isolated child may work: its supervisor holds one of the instance's step slots for it (#332). It has one from
 * its start, gives it back while the child only waits for its own children, and asks for one when that wait is over. Until the supervisor
 * says that it has one, no step starts: never more processes work than the instance has slots.
 */
export class ForkPermit {
  /** How many waits began: a slot given for an earlier wait, told late, is none for the next. */
  #waits = 0;
  #isGiven = true;
  #given = new AbortController();

  /** `tell`: says to the supervisor that the child's wait number `wait` began, or is over. */
  constructor(private readonly tell: (told: { isWaiting: boolean; wait: number }) => void) {}

  /** The child only waits for its own children, or goes on. */
  waits(isWaiting: boolean): void {
    if (isWaiting) {
      this.#waits += 1;
      this.#isGiven = false;
    }
    this.tell({ isWaiting, wait: this.#waits });
  }

  /** The supervisor has a slot for this process, asked for after its wait number `wait`. */
  given(wait: number): void {
    if (wait !== this.#waits || this.#isGiven) return;
    this.#isGiven = true;
    const waiting = this.#given;
    this.#given = new AbortController();
    waiting.abort();
  }

  /** Once the process has its slot: `true`; `false` when `signal` aborts first (a cancel, a lost lease, the stop). */
  async granted(signal: AbortSignal): Promise<boolean> {
    while (!this.#isGiven && !signal.aborted) await abortOf([this.#given.signal, signal]);
    return !signal.aborted;
  }
}

/** Resolves when the first of `signals` aborts. */
const abortOf = (signals: AbortSignal[]): Promise<void> =>
  new Promise((resolve) => {
    const any = AbortSignal.any(signals);
    if (any.aborted) resolve();
    else
      any.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
  });

/**
 * The step slots inside the process of an isolated child. A step takes one of them, enters its lease, and works once the process itself has
 * its slot (`granted`): entering is what ends the process's wait and asks for that slot, and nothing gives it away while a step is entered.
 */
export class ForkStepSlots extends StepSlots {
  constructor(
    maxConcurrentSteps: number,
    clock: Clock,
    private readonly permit: Pick<ForkPermit, "granted">,
  ) {
    super(maxConcurrentSteps, clock);
  }

  override readonly granted = async (signal: AbortSignal, watch?: QueueWatch): Promise<boolean> => {
    watch?.enter();
    try {
      return await this.permit.granted(signal);
    } finally {
      watch?.leave();
    }
  };
}
