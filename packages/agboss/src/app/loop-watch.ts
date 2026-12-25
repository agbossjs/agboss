import { waitOf, type Clock } from "../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { RENEW_BOUND, RENEW_EVERY, sentAtOf, type SentAt } from "./lease-fence.js";

/** How often a holder looks at its clocks while a renewal of its lease is not confirmed. */
const BEAT: Milliseconds = seconds(1);

/** The longest a holder may stand still: half a renewal's bound, so that at least the other half was a wait for the store. */
const MOST_STILL: Milliseconds = waitOf(RENEW_BOUND / 2);

/**
 * Whether the holder of a lease ran while its store gave no answer (#1878). A step that blocks the event loop, a swapped process and a
 * suspended host end the same calls as a store that does not answer: their bounds pass while nobody can read an answer. Only the holder can
 * tell the two apart, by the time between two of its own turns. It looks at each renewal, and every second from a renewal until one is
 * confirmed; a lease whose renewals are answered costs no timer. Once it stood still, that holds until the next confirmed renewal.
 */
export class LoopWatch {
  #last: SentAt;
  #hasStood = false;
  #isUnrenewed = false;
  /** Stops the looks of every second; `undefined` while there are none. */
  #beats: AbortController | undefined;

  constructor(
    private readonly clock: Clock,
    private readonly working: AbortSignal,
  ) {
    this.#last = sentAtOf(clock);
  }

  /** The holder ran since the last confirmed renewal, up to now. */
  get hasRun(): boolean {
    this.#look();
    return !this.#hasStood;
  }

  /** The last renewal was sent and not answered, and the holder ran all the while. */
  get isUnansweredAwake(): boolean {
    return this.#isUnrenewed && this.hasRun;
  }

  /** A renewal is due now: from here on every second counts. */
  due(): void {
    this.#look();
    if (this.#beats !== undefined) return;
    this.#beats = new AbortController();
    void this.#beat(AbortSignal.any([this.#beats.signal, this.working]));
  }

  /** What the store said to a renewal; `undefined`: nothing. */
  answered(renewed: Milliseconds | false | undefined): void {
    this.#isUnrenewed = renewed === undefined;
    if (renewed === undefined) {
      this.due();
      return;
    }
    this.#beats?.abort();
    this.#beats = undefined;
    this.#hasStood = false;
    this.#last = sentAtOf(this.clock);
  }

  async #beat(beating: AbortSignal): Promise<void> {
    for (;;) {
      await this.clock.sleep(BEAT, beating);
      if (beating.aborted) return;
      this.#look();
    }
  }

  /** The time since the last look, on the clock that shows more of it: a suspended host stops the monotonic one. */
  #look(): void {
    const now = sentAtOf(this.clock);
    const passed = Math.max(now.monotonic - this.#last.monotonic, now.wall - this.#last.wall);
    const expected = this.#beats === undefined ? RENEW_EVERY : BEAT;
    if (passed > expected + MOST_STILL) this.#hasStood = true;
    this.#last = now;
  }
}
