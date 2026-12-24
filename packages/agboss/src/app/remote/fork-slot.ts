import type { SlotHold } from "../../flow/runtime/launch/slot-queue.js";
import type { StepHolds } from "../step-slots.js";

/**
 * The step slot of one isolated worker's process: held while the process works, given back while it only waits for its own children —
 * or a chain of processes longer than the instance's slots would wait for ever — and taken again when that wait is over. The process starts
 * its next step only once it is told of its slot (`ForkPermit`), so never more processes work than the instance has slots. Nobody waits for
 * ever: whoever holds a slot is at work, and needs no other one to finish.
 */
export class ForkSlot {
  readonly #gone = new AbortController();
  #hold: SlotHold | undefined;
  #isWaiting = false;
  /** Ends the wait for a slot of a process that waits for its children again. */
  #taking = new AbortController();

  constructor(
    private readonly slots: StepHolds | undefined,
    /** The child's depth: how its process stands in the queue for a slot, and what the supervisor counts it by. */
    readonly depth: number,
    hold: SlotHold | undefined,
  ) {
    this.#hold = hold;
  }

  /** The process says that it only waits for its children, or that the wait is over: `granted` once it has a slot again. Whether that freed a slot. */
  waits(isWaiting: boolean, granted: () => void): boolean {
    if (this.slots === undefined || this.#gone.signal.aborted || isWaiting === this.#isWaiting)
      return false;
    this.#isWaiting = isWaiting;
    if (!isWaiting) {
      void this.#takeBack(this.slots, granted);
      return false;
    }
    this.#taking.abort();
    return this.#release();
  }

  /** The process is gone. */
  end(): void {
    this.#gone.abort();
    this.#release();
  }

  #release(): boolean {
    const hold = this.#hold;
    this.#hold = undefined;
    hold?.release();
    return hold !== undefined;
  }

  async #takeBack(slots: StepHolds, granted: () => void): Promise<void> {
    const taking = new AbortController();
    this.#taking = taking;
    const unwanted = AbortSignal.any([taking.signal, this.#gone.signal]);
    // before a new process: this one has work begun
    const hold = await slots.take({ depth: this.depth, closesBranch: true }, unwanted);
    if (hold === undefined) return;
    if (unwanted.aborted) {
      hold.release();
      return;
    }
    this.#hold = hold;
    granted();
  }
}

/** A step slot of the instance for a new process: `undefined` without a cap, `null` when none is free. */
export async function slotForFork(
  slots: StepHolds | undefined,
  depth: number,
  stopped: AbortSignal,
): Promise<SlotHold | undefined | null> {
  if (slots === undefined) return undefined;
  if (slots.freeSlots() <= 0) return null;
  return (await slots.take({ depth, closesBranch: false }, stopped)) ?? null;
}
