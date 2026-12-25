import { ShadowBoundaryError } from "./shadow-boundary-error.js";
import type { ShadowBoundaryMiss } from "./shadow-kinds.js";

/**
 * What one replay heard of its leaks (#1477): the first boundary it left its world at. Fail closed — a leak
 * is recorded before the error is thrown, so a component that catches the error and goes on cannot turn the
 * replay into a match; and the replay is halted (`onTrip`) at the first one.
 */
export class ShadowTripwire {
  #first: ShadowBoundaryMiss | undefined;

  /** `errorOf`: what a leak is told as; default the replay's own error (an eval attempt has its own, #884). */
  constructor(
    private readonly onTrip: () => void = () => undefined,
    private readonly errorOf: (miss: ShadowBoundaryMiss) => ShadowBoundaryError = (miss) =>
      new ShadowBoundaryError({ miss }),
  ) {}

  /** The first leak; `undefined` while there was none. */
  get first(): ShadowBoundaryMiss | undefined {
    return this.#first;
  }

  /** Records a leak and returns the error to throw where it was stopped. */
  trip(miss: ShadowBoundaryMiss): ShadowBoundaryError {
    if (this.#first === undefined) {
      this.#first = miss;
      this.onTrip();
    }
    return this.errorOf(miss);
  }
}
