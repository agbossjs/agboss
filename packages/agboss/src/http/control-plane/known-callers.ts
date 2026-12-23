import type { Clock } from "../../infrastructure/clock.js";
import { minutes } from "../../units/index.js";

/** How long an accepted (address, credential) is remembered. */
const REMEMBERED_FOR = minutes(5);
/** The pairs kept at most: the one used longest ago goes first. */
const MAX_KNOWN = 10_000;

/**
 * The (address, credential) pairs the authenticator accepted lately (#1626): a try with one of them is no guess, so it is
 * never counted — a caller that is known is not locked out by strangers who share its address.
 */
export class KnownCallers {
  readonly #until = new Map<string, number>();

  constructor(private readonly clock: Clock) {}

  /** Whether `key` was accepted within the last minutes. */
  has(key: string): boolean {
    const until = this.#until.get(key);
    return until !== undefined && this.clock.monotonicNow() < until;
  }

  /** Remembers `key` (or its time anew), as the most recent. */
  remember(key: string): void {
    this.#until.delete(key);
    this.#until.set(key, this.clock.monotonicNow() + REMEMBERED_FOR);
    if (this.#until.size <= MAX_KNOWN) return;
    const oldest = this.#until.keys().next();
    if (oldest.done !== true) this.#until.delete(oldest.value);
  }

  /** Forgets `key`: the credential was refused. */
  forget(key: string): void {
    this.#until.delete(key);
  }
}
