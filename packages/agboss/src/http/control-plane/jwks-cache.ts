import type { JsonWebKey } from "node:crypto";
import { bytesWithin } from "../../cloud/bounded-body.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { Clock } from "../../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../../units/index.js";

/**
 * The issuer's keys (#1626): fetched over HTTPS, kept for `ttl` on the clock, renewed single-flight.
 * A `kid` the keys do not hold renews them at most once in `refreshGap` — a token with made-up kids
 * cannot make the control plane hammer the issuer — and an outage of the issuer is an error, never
 * a token verified against keys the cache can no longer vouch for.
 */

/** The JWKS answer read, at most: a key set is small. */
const MAX_JWKS_BYTES = 256 * 1024;
/** The keys kept from one answer, at most. */
const MAX_KEYS = 100;
const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A key of the issuer's set, with the members the verifier reads. */
export type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string };

/** What a cache is made of. */
export interface JwksCacheOptions {
  readonly uri: string;
  readonly clock: Clock;
  readonly ttl: Milliseconds;
  readonly refreshGap: Milliseconds;
  /** How long one fetch may take. */
  readonly fetchTimeout: Milliseconds;
  readonly fetch: typeof fetch;
}

/** The JWKS endpoint could not be read: the token is neither valid nor invalid. */
export class JwksUnavailableError extends Error {
  constructor() {
    super("the issuer's keys could not be fetched");
    this.name = "JwksUnavailableError";
  }
}

/** The URL of the key set: `https:`, or `http:` to this machine; anything else fails the start. */
export function jwksUriOf(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  const isSecure =
    url !== undefined &&
    (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)));
  if (!isSecure || url.username !== "" || url.password !== "")
    throw new ConfigError.Option({
      message:
        "[control.jwks-uri-insecure] jwksUri must be an https URL without credentials (http only to localhost, 127.0.0.1 or [::1])",
    });
  return url.href;
}

/** The keys of an answer's body; `undefined` when it is no key set (an absent body is none). */
const keysOf = (body: Uint8Array | undefined): readonly Jwk[] | undefined => {
  // prettier-ignore
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    // what is no list has no `filter`: the catch answers it as it answers a body that is no JSON
    const keys = Reflect.get(Object(parsed), "keys") as readonly unknown[];
    return keys
      .filter((key): key is Jwk => typeof key === "object" && key !== null && !Array.isArray(key))
      .slice(0, MAX_KEYS);
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
};

/** The issuer's key set, cached. */
export class JwksCache {
  // Stryker disable next-line ArrayDeclaration: equivalent: never read before the first answer sets it (the cache is expired until then)
  #keys: readonly Jwk[] = [];
  /** When the keys were read; `undefined` before the first answer. */
  #fetchedAt: number | undefined;
  #attemptedAt: number | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(private readonly options: JwksCacheOptions) {}

  /** The keys that may have signed a token with `kid` (all of them without one); none when unknown. */
  async keysFor(kid: string | undefined): Promise<readonly Jwk[]> {
    if (this.#isExpired()) {
      // an issuer that failed is not asked again within the gap: its callers are told at once
      if (this.#inFlight === undefined && !this.#mayRetry()) throw new JwksUnavailableError();
      await this.#renew();
    } else if (
      kid !== undefined &&
      !this.#holds(kid) &&
      (this.#inFlight !== undefined || this.#mayRetry())
    ) {
      // the keys in hand are fresh: a failed look for a new one leaves the kid unknown (a refusal), not an outage
      await this.#renew().catch(() => undefined);
    }
    return this.#keys.filter((key) => kid === undefined || key.kid === kid);
  }

  #now(): number {
    return this.options.clock.monotonicNow();
  }

  #isExpired(): boolean {
    return this.#fetchedAt === undefined || this.#now() - this.#fetchedAt >= this.options.ttl;
  }

  #holds(kid: string): boolean {
    return this.#keys.some((key) => key.kid === kid);
  }

  #mayRetry(): boolean {
    return (
      this.#attemptedAt === undefined || this.#now() - this.#attemptedAt >= this.options.refreshGap
    );
  }

  #renew(): Promise<void> {
    this.#inFlight ??= this.#fetch().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  async #fetch(): Promise<void> {
    this.#attemptedAt = this.#now();
    const abort = new AbortController();
    const release = new AbortController();
    // the fetch is given up on after `fetchTimeout` on the clock, and the timer let go once it has answered
    void this.options.clock.sleep(this.options.fetchTimeout, release.signal).then(() => {
      abort.abort();
    });
    try {
      const response = await this.options.fetch(this.options.uri, {
        redirect: "error",
        headers: { accept: "application/json" },
        signal: abort.signal,
      });
      const keys = keysOf(response.ok ? await bytesWithin(response, MAX_JWKS_BYTES) : undefined);
      if (keys === undefined) throw new JwksUnavailableError();
      this.#keys = keys;
      this.#fetchedAt = this.#now();
    } catch {
      throw new JwksUnavailableError();
    } finally {
      release.abort();
    }
  }
}

/** The default fetch timeout and refresh gap of a cache. */
export const JWKS_DEFAULTS = { fetchTimeout: seconds(5), refreshGap: seconds(10) } as const;
