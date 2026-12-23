import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ControlPlaneAuthKind,
  isControlPlaneAuthResult,
  type ControlPlaneAuthenticatorHandler,
} from "./auth-result.js";
import { sendError } from "./refusal.js";
import type { KnownCallers } from "./known-callers.js";
import type { TokenBuckets } from "./rate-limit.js";
import type { ControlPlanePrincipal } from "./types.js";

/** The header a client sends when its user typed `--actor`: the identity it expects to act as. */
export const EXPECTED_ACTOR_HEADER = "x-agboss-expected-actor";
/** The organisation that goes with it, when the user typed `--org`. */
export const EXPECTED_ORG_HEADER = "x-agboss-expected-org";

/** Tells the host's `onError` of an error; a failure of the hook itself is the host's, never the answer's. */
export function notifyHost(
  onError: ((error: unknown, req: IncomingMessage) => void) | undefined,
  error: unknown,
  req: IncomingMessage,
): void {
  try {
    onError?.(error, req);
  } catch {
    // the hook is the host's: its own failure never changes the answer
  }
}

/** What admits a request. */
export interface Admission {
  readonly authenticator: ControlPlaneAuthenticatorHandler;
  readonly buckets: TokenBuckets | undefined;
  /** What a stranger may try (with `rateLimit`): the credential's bucket and the address's. */
  readonly tries: TryLimits | undefined;
  /** The pairs accepted lately: never counted as tries. */
  readonly known: KnownCallers | undefined;
  /** What a request offers as its credential, as the authenticator reads it: `Authorization` unless the host says otherwise. */
  readonly credentialKey: (req: IncomingMessage) => string | undefined;
  /** Where a request comes from, as the host trusts it: the socket's address unless the host says otherwise. */
  readonly clientAddress: (req: IncomingMessage) => string;
  readonly onError: ((error: unknown, req: IncomingMessage) => void) | undefined;
}

/** The buckets a stranger's tries are counted in: one per (address, credential), and one per address with a higher ceiling. */
export interface TryLimits {
  readonly credential: TokenBuckets;
  readonly address: TokenBuckets;
}

/** What the address's ceiling is, times the credential's: a few credentials of one office, not a table of guesses. */
export const ADDRESS_CEILING_FACTOR = 10;

/** What a try took, to give back to a caller who turns out to be known. */
interface Reservation {
  readonly refund: () => void;
  /** The pair of this try, to remember once the caller is accepted, and to forget once it is refused. */
  readonly pair: string | undefined;
}

/**
 * Takes a token of the credential's bucket (a request with a credential) and one of the address's before anything is
 * judged, in the same turn — so parallel tries cannot overshoot either — and gives both back when the caller turns out to be
 * known. A refused try keeps them: a guess costs. A pair accepted lately costs nothing. `wait` is the seconds until the
 * next token when a bucket is empty (nothing is taken).
 */
function reserved(
  admission: Admission,
  req: IncomingMessage,
): Reservation | { readonly wait: number } | undefined {
  const limits = admission.tries;
  if (limits === undefined) return undefined;
  const address = admission.clientAddress(req);
  const offered = admission.credentialKey(req);
  const pair =
    offered === undefined
      ? undefined
      : `${address}\0${createHash("sha256").update(offered).digest("hex")}`;
  if (pair !== undefined && admission.known?.has(pair) === true)
    return { refund: () => undefined, pair };
  const own = pair === undefined ? undefined : limits.credential.take(pair);
  if (own !== undefined) return { wait: own };
  const shared = limits.address.take(address);
  if (shared !== undefined) {
    if (pair !== undefined) limits.credential.refund(pair);
    return { wait: shared };
  }
  return {
    pair,
    refund: () => {
      if (pair !== undefined) limits.credential.refund(pair);
      limits.address.refund(address);
    },
  };
}

/**
 * The caller of a request, or `undefined` once it is answered: `401` (with its challenge) or `403` from the
 * authenticator, `500` when it threw or answered what the builders did not make (never its text), `403
 * control.actor-mismatch` when the client's expected actor is not the principal, `429` over the rate limit.
 * Nothing of the request runs before this.
 */
export async function admitted(
  admission: Admission,
  req: IncomingMessage,
  res: ServerResponse,
  operation: string,
): Promise<ControlPlanePrincipal | undefined> {
  const tried = reserved(admission, req);
  if (tried !== undefined && "wait" in tried) {
    sendError(res, 429, "control.rate-limited", "too many requests", {
      "retry-after": String(tried.wait),
    });
    return undefined;
  }
  let answer: unknown;
  try {
    answer = await admission.authenticator.authenticate({ http: req, operation });
  } catch (error) {
    notifyHost(admission.onError, error, req);
  }
  if (!isControlPlaneAuthResult(answer)) {
    sendError(res, 500, "control.authentication-failed", "the caller could not be resolved");
    return undefined;
  }
  if (answer.kind !== ControlPlaneAuthKind.Authenticated && tried?.pair !== undefined)
    admission.known?.forget(tried.pair);
  if (answer.kind === ControlPlaneAuthKind.Unauthenticated) {
    const challenge =
      answer.challenge === undefined ? {} : { "www-authenticate": answer.challenge };
    sendError(res, 401, "control.unauthenticated", answer.reason, challenge);
    return undefined;
  }
  if (answer.kind === ControlPlaneAuthKind.Forbidden) {
    sendError(res, 403, "control.forbidden", answer.reason);
    return undefined;
  }
  tried?.refund();
  if (tried?.pair !== undefined) admission.known?.remember(tried.pair);
  const { principal } = answer;
  const expected = req.headers[EXPECTED_ACTOR_HEADER];
  const expectedOrg = req.headers[EXPECTED_ORG_HEADER];
  if (
    (expected !== undefined && expected !== principal.actor.id) ||
    (expectedOrg !== undefined && expectedOrg !== principal.actor.orgId)
  ) {
    sendError(res, 403, "control.actor-mismatch", "authenticated principal does not match --actor");
    return undefined;
  }
  const wait = admission.buckets?.take(principal.rateLimitKey ?? principal.actor.id);
  if (wait !== undefined) {
    const headers = { "retry-after": String(wait) };
    sendError(res, 429, "control.rate-limited", "too many requests", headers);
    return undefined;
  }
  return principal;
}
