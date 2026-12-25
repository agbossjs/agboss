import { waitOf, type Clock } from "../../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import { EXECUTION_LEASE, LEASE_SAFETY_MARGIN } from "../lease-fence.js";

/** The next look after a normal one. */
export const WATCH_EVERY: Milliseconds = seconds(10);
/** The next look after one a store did not answer. */
export const RETRY_EVERY: Milliseconds = seconds(5);

/** How long a child works on while its tree cannot be read (#1892): as long as a holder trusts a lease nobody confirms. */
const UNREAD_AT_MOST: Milliseconds = waitOf(EXECUTION_LEASE - LEASE_SAFETY_MARGIN);

/** A wake-up this much later than asked for: the process was frozen, the store was not. */
const FROZEN_BY: Milliseconds = seconds(1);

/** How long a child is trusted without a whole look, and when the next look is due. */
export class LookTrust {
  #readAt: number;
  #next = WATCH_EVERY;

  constructor(private readonly clock: Clock) {
    this.#readAt = clock.monotonicNow();
  }

  #left(): number {
    return this.#readAt + UNREAD_AT_MOST - this.clock.monotonicNow();
  }

  /**
   * Waits for the next look; how long it may take. An instance that was frozen past the trust asked no store meanwhile, so it
   * gets one look before it gives the child up.
   */
  async nextLook(signal: AbortSignal): Promise<Milliseconds> {
    const wait = waitOf(Math.min(this.#next, this.#left()));
    const due = this.clock.monotonicNow() + wait;
    await this.clock.sleep(wait, signal);
    const wasFrozen = this.clock.monotonicNow() - due >= FROZEN_BY;
    return waitOf(wasFrozen ? Math.max(this.#left(), RETRY_EVERY) : this.#left());
  }

  /** What the look said: only a whole one, as of when it was sent, is trusted. */
  looked(isWhole: boolean, sentAt: number): void {
    this.#next = isWhole ? WATCH_EVERY : RETRY_EVERY;
    if (isWhole) this.#readAt = sentAt;
  }

  isOver(): boolean {
    return this.#left() <= 0;
  }
}
