import { ConfigError } from "../../core/error-families/config-errors.js";
import type { Clock } from "../../infrastructure/clock.js";

/**
 * `controlPlane.rateLimit` (#1626): a token bucket per caller (`principal.rateLimitKey`, else the actor's id), on the
 * application's `Clock`. Without the option the plane limits nothing.
 */
export interface ControlPlaneRateLimit {
  /** The most requests a caller may make at once (the bucket's size): a whole number of 1 or more. */
  readonly burst: number;
  /** How many requests a second the bucket gives back: more than 0. */
  readonly perSecond: number;
}

/** The callers kept at most: the one used longest ago is dropped when more are asked for. */
const MAX_BUCKETS = 10_000;

interface Bucket {
  tokens: number;
  at: number;
}

/** The buckets of the callers. */
export class TokenBuckets {
  readonly #buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: ControlPlaneRateLimit,
    private readonly clock: Clock,
  ) {}

  /** `undefined` when the caller may go on (a token is taken); else the seconds to wait for the next one. */
  take(key: string): number | undefined {
    const wait = this.wait(key);
    if (wait === undefined) this.spend(key);
    return wait;
  }

  /** `undefined` when the caller has a token (none is taken); else the seconds to wait for the next one. */
  wait(key: string): number | undefined {
    const bucket = this.#refilled(key);
    return bucket.tokens >= 1 ? undefined : Math.ceil((1 - bucket.tokens) / this.limit.perSecond);
  }

  /** Takes a token of the caller's (as many as it has: never below none). */
  spend(key: string): void {
    const bucket = this.#refilled(key);
    bucket.tokens = Math.max(0, bucket.tokens - 1);
  }

  /** Gives a token back (never above the burst): what a try took of a caller who turned out to be known. */
  refund(key: string): void {
    const bucket = this.#refilled(key);
    bucket.tokens = Math.min(this.limit.burst, bucket.tokens + 1);
  }

  #refilled(key: string): Bucket {
    const now = this.clock.monotonicNow();
    const bucket = this.#buckets.get(key) ?? { tokens: this.limit.burst, at: now };
    const refilled = ((now - bucket.at) / 1000) * this.limit.perSecond;
    bucket.tokens = Math.min(this.limit.burst, bucket.tokens + refilled);
    bucket.at = now;
    this.#buckets.delete(key);
    this.#buckets.set(key, bucket);
    if (this.#buckets.size > MAX_BUCKETS) this.#prune();
    return bucket;
  }

  #prune(): void {
    const oldest = this.#buckets.keys().next();
    if (oldest.done !== true) this.#buckets.delete(oldest.value);
  }
}

/** A limit that can be held to: a whole burst of 1 or more and a refill above 0 — else `Retry-After` is `Infinity`. */
export function checkedRateLimit(limit: ControlPlaneRateLimit): ControlPlaneRateLimit {
  if (
    !Number.isInteger(limit.burst) ||
    limit.burst < 1 ||
    !(Number.isFinite(limit.perSecond) && limit.perSecond > 0)
  )
    throw new ConfigError.Option({
      message:
        "[control.rate-limit-invalid] rateLimit is a whole burst of 1 or more and a perSecond above 0",
    });
  return limit;
}
