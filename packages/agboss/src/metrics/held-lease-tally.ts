import type { HeldLeases } from "../app/execution-leases.js";

/** How many of one thing an instance holds now: each counts until its `until` aborts; one already over is not counted. */
class HeldTally {
  #held = 0;

  get held(): number {
    return this.#held;
  }

  hold(until: AbortSignal): void {
    if (until.aborted) return;
    this.#held += 1;
    until.addEventListener(
      "abort",
      () => {
        this.#held -= 1;
      },
      { once: true },
    );
  }
}

/**
 * How many tree leases one instance holds now (#485, `agboss.instance.leases.held`): a held lease
 * counts from its take until it is released, or lost.
 */
export class HeldLeaseTally extends HeldTally implements HeldLeases {
  /** The queued roots its worker holds back (#1609, `agboss.instance.roots.held_back`): each until its row is put back. */
  readonly roots = new HeldTally();
}
