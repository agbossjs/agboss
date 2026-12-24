import { ConfigError } from "../core/error-families/config-errors.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";

/**
 * One credential or token that is renewed before it expires (#1618): the same rules for AWS keys,
 * Entra tokens and Google tokens, measured on the clock's monotonic time so a step of the wall clock moves
 * nothing.
 * - A value with more than `REFRESH_AHEAD_MS` left is used as it is.
 * - A value that is still valid but within `REFRESH_AHEAD_MS` of its end is used as it is too, while one
 *   exchange renews it in the background: a slow token service never delays a call that has a valid token.
 * - A value within `LEAST_LEFT_MS` of its end may end on its way to the server: its callers wait for that exchange, and use the
 *   value when it fails. The half-life rule below comes first, so a value that never lives longer is no exchange per call.
 * - With no valid value, the callers wait for one exchange together (single flight).
 * - An exchange that fails is not tried again before its backoff ends — `FIRST_BACKOFF_MS`, doubled after each
 *   failure in a row up to `MOST_BACKOFF_MS`: until then a caller with no valid value gets the same failure at
 *   once, and a caller with one keeps using it.
 * - A value that lives five minutes or less (IMDS near its rotation) is renewed behind its callers at most once
 *   every half of its life, and never more often than `MOST_REFRESH_GAP_MS`: a short life is no storm of
 *   exchanges against STS or a metadata service.
 * - An exchange that answers a value already expired (a wall clock ahead of the service's, or keys handed out
 *   at their end) is a failed one, backed off like every failed exchange: such a value would only be refused, and used
 *   anyway it would start an exchange at every call. It fails closed, with the reason.
 */

/** A token with less than this left is renewed. */
export const REFRESH_AHEAD_MS = 5 * 60_000;
/** A token with less than this left is not handed out while it can be renewed: a connect takes seconds. */
export const LEAST_LEFT_MS = 10_000;
/** How long after a failed exchange the next one waits. */
export const FIRST_BACKOFF_MS = 1_000;
/** The longest wait between failed exchanges. */
export const MOST_BACKOFF_MS = 60_000;
/** The longest wait between two renewals of a value that lives five minutes or less. */
export const MOST_REFRESH_GAP_MS = 60_000;

/** What an exchange gives: the value and how long it lives from now (`Infinity`: never). */
export interface Fresh<T> {
  readonly value: T;
  readonly lifetimeMs: number;
}

interface Held<T> {
  readonly value: T;
  /** When it expires, on the clock's monotonic time. */
  readonly expiresAt: number;
  /** When it may be renewed behind its callers, on the clock's monotonic time. */
  readonly renewableAt: number;
}

interface Failed {
  readonly error: unknown;
  /** When the next exchange may be tried, on the clock's monotonic time. */
  readonly until: number;
  readonly backoff: number;
}

/** An exchange's answer, when it has life left: one already expired is a failure of the exchange. */
function unexpired<T>(fresh: Fresh<T>): Fresh<T> {
  if (fresh.lifetimeMs > 0) return fresh;
  throw new ConfigError.ModelProvider({
    message:
      "the credential service answered a value that has already expired (is this host's clock ahead of it?)",
  });
}

export class RefreshingCache<T> {
  readonly #exchange: () => Promise<Fresh<T>>;
  readonly #clock: Clock;
  #held: Held<T> | undefined;
  #refreshing: Promise<Held<T>> | undefined;
  #failed: Failed | undefined;

  constructor(exchange: () => Promise<Fresh<T>>, clock: Clock = systemClock) {
    this.#exchange = exchange;
    this.#clock = clock;
  }

  /** A valid value: the one in hand (renewed behind it when it nears its end, before it at its very end), else one exchange all callers wait for. */
  async get(): Promise<T> {
    const held = this.#held;
    if (held === undefined || this.#remaining(held) <= 0) {
      const failed = this.#backingOff();
      if (failed !== undefined) throw failed.error;
      return (await this.#refresh()).value;
    }
    const renewal = this.#renewalOf(held);
    if (renewal === undefined) return held.value;
    const renewed = renewal.then(
      (fresh) => fresh.value,
      (error: unknown) => {
        // refused or ended meanwhile: it is no value any more
        if (this.#held === held && this.#remaining(held) > 0) return held.value;
        throw error;
      },
    );
    if (this.#remaining(held) <= LEAST_LEFT_MS) return await renewed;
    renewed.catch(() => undefined);
    return held.value;
  }

  /** The exchange that renews `held`: the one that runs, or a new one when it nears its end and one may be tried. */
  #renewalOf(held: Held<T>): Promise<Held<T>> | undefined {
    if (this.#refreshing !== undefined) return this.#refreshing;
    const isDue =
      this.#remaining(held) <= REFRESH_AHEAD_MS &&
      this.#clock.monotonicNow() >= held.renewableAt &&
      this.#backingOff() === undefined;
    return isDue ? this.#refresh() : undefined;
  }

  /** How long the value in hand still holds, on the clock's monotonic time; none when there is no valid one. */
  remainingMs(): number | undefined {
    const held = this.#held;
    const left = held === undefined ? 0 : this.#remaining(held);
    return left > 0 ? left : undefined;
  }

  /**
   * How long until the value in hand is worth asking for again, for a caller that renews on a timer: until `REFRESH_AHEAD_MS`
   * before its end, half its life when it is that short, or the end of the backoff when the last exchange failed. Never 0 while an
   * exchange runs, so such a timer does not spin. None when no valid value is held or it never ends.
   */
  nextRenewalInMs(): number | undefined {
    const held = this.#held;
    if (held === undefined || this.#remaining(held) <= 0 || held.expiresAt === Infinity)
      return undefined;
    const due = Math.max(
      held.expiresAt - REFRESH_AHEAD_MS,
      held.renewableAt,
      this.#failed?.until ?? 0,
    );
    const wait = Math.max(0, due - this.#clock.monotonicNow());
    return this.#refreshing === undefined ? wait : Math.max(wait, FIRST_BACKOFF_MS);
  }

  /** The server refused `value`: it is not used again; one exchange follows the first caller that asks. */
  rejected(matches: (value: T) => boolean): void {
    if (this.#held !== undefined && matches(this.#held.value)) this.#held = undefined;
  }

  #remaining(held: Held<T>): number {
    return held.expiresAt - this.#clock.monotonicNow();
  }

  /** The failed exchange whose backoff is running; none when the next exchange may be tried. */
  #backingOff(): Failed | undefined {
    const failed = this.#failed;
    return failed !== undefined && this.#clock.monotonicNow() < failed.until ? failed : undefined;
  }

  #refresh(): Promise<Held<T>> {
    this.#refreshing ??= this.#exchange()
      .then(unexpired)
      .then(
        (fresh) => {
          const now = this.#clock.monotonicNow();
          const held = {
            value: fresh.value,
            expiresAt: now + fresh.lifetimeMs,
            renewableAt: now + Math.min(fresh.lifetimeMs / 2, MOST_REFRESH_GAP_MS),
          };
          this.#held = held;
          this.#failed = undefined;
          return held;
        },
        (error: unknown) => {
          const backoff =
            this.#failed === undefined
              ? FIRST_BACKOFF_MS
              : Math.min(this.#failed.backoff * 2, MOST_BACKOFF_MS);
          this.#failed = { error, until: this.#clock.monotonicNow() + backoff, backoff };
          throw error;
        },
      )
      .finally(() => {
        this.#refreshing = undefined;
      });
    return this.#refreshing;
  }
}
