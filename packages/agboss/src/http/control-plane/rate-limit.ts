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
    const now = this.clock.monotonicNow();
    const bucket = this.#buckets.get(key) ?? { tokens: this.limit.burst, at: now };
    const refilled = ((now - bucket.at) / 1000) * this.limit.perSecond;
    bucket.tokens = Math.min(this.limit.burst, bucket.tokens + refilled);
    bucket.at = now;
    this.#buckets.delete(key);
    this.#buckets.set(key, bucket);
    if (this.#buckets.size > MAX_BUCKETS) this.#prune();
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return undefined;
    }
    return Math.ceil((1 - bucket.tokens) / this.limit.perSecond);
  }

  #prune(): void {
    const oldest = this.#buckets.keys().next();
    if (oldest.done !== true) this.#buckets.delete(oldest.value);
  }
}
