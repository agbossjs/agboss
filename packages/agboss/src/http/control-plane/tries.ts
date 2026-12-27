import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Admission } from "./admission.js";
import type { TokenBuckets } from "./rate-limit.js";

/** What a try to authenticate costs under `rateLimit` (#1626): taken before the authenticator is asked, given back to who is known. */

/** The buckets a stranger's tries are counted in: one per (address, credential), and one per address with a higher ceiling. */
export interface TryLimits {
  readonly credential: TokenBuckets;
  readonly address: TokenBuckets;
  /** One per known (address, credential): finite, at the address's rate, and what caps the tries in flight on a pair. */
  readonly known: TokenBuckets;
}

/** What the address's ceiling is, times the credential's: a few credentials of one office, not a table of guesses. */
export const ADDRESS_CEILING_FACTOR = 10;

/** What a try took, to give back to a caller who turns out to be known. */
export interface Reservation {
  readonly refund: () => void;
  /** The try was refused: a known pair is charged as a stranger's try now, and forgotten. */
  readonly refused: () => void;
  /** The authenticator failed: the credential gets its try back, the address does not — a caller with many cannot ask for ever. */
  readonly failed: () => void;
  /** The pair of this try, to remember once the caller is accepted. */
  readonly pair: string | undefined;
}

/** The seconds until the next token when a bucket is empty (nothing is taken). */
export interface Crowded {
  readonly wait: number;
}

/**
 * A try of a pair accepted lately: a finite bucket of its own caps its tries in flight; a refusal charges the credential and
 * the address as a stranger's try and forgets the pair.
 */
function knownTry(
  admission: Admission,
  limits: TryLimits,
  pair: string,
  address: string,
): Reservation | Crowded {
  const crowded = limits.known.take(pair);
  if (crowded !== undefined) return { wait: crowded };
  return {
    pair,
    refund: () => {
      limits.known.refund(pair);
    },
    // the pair's own bucket is finite, and holds none of the strangers' tokens: the try stays taken
    failed: () => undefined,
    refused: () => {
      limits.known.refund(pair);
      limits.credential.take(pair);
      limits.address.take(address);
      // Stryker disable next-line OptionalChaining: equivalent: knownTry is only reached when admission.known?.has(pair) === true
      admission.known?.forget(pair);
    },
  };
}

/** A stranger's try: a token of its credential's bucket (when it names one) and one of its address's. */
function strangerTry(
  limits: TryLimits,
  pair: string | undefined,
  address: string,
): Reservation | Crowded {
  const own = pair === undefined ? undefined : limits.credential.take(pair);
  if (own !== undefined) return { wait: own };
  const giveBack = (): void => {
    if (pair !== undefined) limits.credential.refund(pair);
  };
  const shared = limits.address.take(address);
  if (shared !== undefined) {
    giveBack();
    return { wait: shared };
  }
  return {
    pair,
    refund: () => {
      giveBack();
      limits.address.refund(address);
    },
    failed: giveBack,
    // a stranger's try keeps its tokens
    refused: () => undefined,
  };
}

/**
 * Takes the tokens of a try before anything is judged, in the same turn — so parallel tries cannot overshoot a bucket — to be
 * given back when the caller turns out to be known. A refused try keeps them: a guess costs. `undefined` without a limit.
 */
export function reserved(
  admission: Admission,
  req: IncomingMessage,
): Reservation | Crowded | undefined {
  const limits = admission.tries;
  if (limits === undefined) return undefined;
  const address = admission.clientAddress(req);
  const offered = admission.credentialKey(req);
  if (offered === undefined) return strangerTry(limits, undefined, address);
  const pair = `${address}\0${createHash("sha256").update(offered).digest("hex")}`;
  return admission.known?.has(pair) === true
    ? knownTry(admission, limits, pair, address)
    : strangerTry(limits, pair, address);
}
