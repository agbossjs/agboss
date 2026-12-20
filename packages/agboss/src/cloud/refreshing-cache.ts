import { systemClock, type Clock } from "../infrastructure/clock.js";

/**
 * One credential or token that is renewed before it expires (#1618): the same rules for AWS keys,
 * Entra tokens and Google tokens. One exchange at a time for every caller (single-flight), measured on the
 * clock's monotonic time so a step of the wall clock moves nothing, renewed five minutes before the
 * end, and a renewal that fails while the one in hand still has time does not drop the call.
 */

/** A token with less than this left is exchanged anew. */
export const REFRESH_AHEAD_MS = 5 * 60_000;

/** What an exchange gives: the value and how long it lives from now (`Infinity`: never). */
export interface Fresh<T> {
  readonly value: T;
  readonly lifetimeMs: number;
}

interface Held<T> {
  readonly value: T;
  /** When it expires, on the clock's monotonic time. */
  readonly expiresAt: number;
}

export class RefreshingCache<T> {
  readonly #exchange: () => Promise<Fresh<T>>;
  readonly #clock: Clock;
  #held: Held<T> | undefined;
  #refreshing: Promise<Held<T>> | undefined;

  constructor(exchange: () => Promise<Fresh<T>>, clock: Clock = systemClock) {
    this.#exchange = exchange;
    this.#clock = clock;
  }

  /** A value with more than five minutes left: the one in hand, else one exchange that all callers wait for. */
  async get(): Promise<T> {
    const held = this.#held;
    if (held !== undefined && this.#remaining(held) > REFRESH_AHEAD_MS) return held.value;
    try {
      return (await this.#refresh()).value;
    } catch (error) {
      // an exchange that fails while the value in hand is still good does not drop the call
      if (held !== undefined && this.#remaining(held) > 0) return held.value;
      throw error;
    }
  }

  /** The server refused `value`: it is not used again; one exchange follows the first caller that asks. */
  rejected(matches: (value: T) => boolean): void {
    if (this.#held !== undefined && matches(this.#held.value)) this.#held = undefined;
  }

  #remaining(held: Held<T>): number {
    return held.expiresAt - this.#clock.monotonicNow();
  }

  #refresh(): Promise<Held<T>> {
    this.#refreshing ??= this.#exchange()
      .then((fresh) => {
        const held = {
          value: fresh.value,
          expiresAt: this.#clock.monotonicNow() + fresh.lifetimeMs,
        };
        this.#held = held;
        return held;
      })
      .finally(() => {
        this.#refreshing = undefined;
      });
    return this.#refreshing;
  }
}
