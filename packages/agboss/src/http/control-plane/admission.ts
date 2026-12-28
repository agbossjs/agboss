import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ControlPlaneAuthKind,
  isControlPlaneAuthResult,
  type RejectedControlPlaneResult,
  type ControlPlaneAuthenticatorHandler,
} from "./auth-result.js";
import { JwksUnavailableError } from "./jwks-cache.js";
import { sendError } from "./refusal.js";
import type { KnownCallers } from "./known-callers.js";
import type { TokenBuckets } from "./rate-limit.js";
import { reserved, type Reservation, type TryLimits } from "./tries.js";
import type { ControlPlanePrincipal } from "./types.js";

/** The header a client sends when its user typed `--actor`: the identity it expects to act as, percent-encoded. */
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
    // Stryker disable next-line OptionalChaining: calling undefined inside try/catch is caught and ignored identically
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

const sendLimited = (res: ServerResponse, wait: number): void => {
  sendError(res, 429, "control.rate-limited", "too many requests", { "retry-after": String(wait) });
};

/** What `judged` answers of a request the built-in OIDC authenticator could not judge: its issuer's keys cannot be read. */
const ISSUER_DOWN = Symbol("issuer down");

/** What the authenticator says of the request; a throw, told to the host, is no answer. */
async function judged(
  admission: Admission,
  req: IncomingMessage,
  operation: string,
): Promise<unknown> {
  try {
    return await admission.authenticator.authenticate({ http: req, operation });
  } catch (error) {
    notifyHost(admission.onError, error, req);
    return error instanceof JwksUnavailableError ? ISSUER_DOWN : undefined;
  }
}

/** Answers a caller the authenticator does not vouch for: `401` with its challenge, or `403`. */
function sendRefused(res: ServerResponse, answer: RejectedControlPlaneResult): void {
  if (answer.kind === ControlPlaneAuthKind.Forbidden) {
    sendError(res, 403, "control.forbidden", answer.reason);
    return;
  }
  sendError(
    res,
    401,
    "control.unauthenticated",
    answer.reason,
    answer.challenge === undefined ? {} : { "www-authenticate": answer.challenge },
  );
}

/** Whether a header is `value`, percent-encoded: a header holds no text outside Latin-1, an id may be one. */
function names(header: string | string[] | undefined, value: string | undefined): boolean {
  if (header === undefined) return true;
  try {
    return decodeURIComponent(String(header)) === value;
  } catch {
    // not percent-encoded text: it names nobody
    return false;
  }
}

/** Whether the principal is who the client expects to act as, when it says so. */
function isExpected(req: IncomingMessage, { actor }: ControlPlanePrincipal): boolean {
  return (
    names(req.headers[EXPECTED_ACTOR_HEADER], actor.id) &&
    names(req.headers[EXPECTED_ORG_HEADER], actor.orgId)
  );
}

/** An outage of the issuer costs a caller nothing; any other failure may be how an authenticator refuses a bad credential. */
function settleUnjudged(tried: Reservation, answer: unknown): void {
  if (answer === ISSUER_DOWN) tried.refund();
  else tried.failed();
}

/** The caller the authenticator vouches for, its try settled; `undefined` once the request is answered. */
async function vouchedFor(
  admission: Admission,
  tried: Reservation | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  operation: string,
): Promise<ControlPlanePrincipal | undefined> {
  const answer = await judged(admission, req, operation);
  if (!isControlPlaneAuthResult(answer)) {
    if (tried !== undefined) settleUnjudged(tried, answer);
    sendError(res, 500, "control.authentication-failed", "the caller could not be resolved");
    return undefined;
  }
  if (answer.kind !== ControlPlaneAuthKind.Authenticated) {
    tried?.refused();
    sendRefused(res, answer);
    return undefined;
  }
  tried?.refund();
  if (tried?.pair !== undefined) admission.known?.remember(tried.pair);
  return answer.principal;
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
    sendLimited(res, tried.wait);
    return undefined;
  }
  const principal = await vouchedFor(admission, tried, req, res, operation);
  if (principal === undefined) return undefined;
  if (!isExpected(req, principal)) {
    sendError(res, 403, "control.actor-mismatch", "authenticated principal does not match --actor");
    return undefined;
  }
  const wait = admission.buckets?.take(principal.rateLimitKey ?? principal.actor.id);
  if (wait === undefined) return principal;
  sendLimited(res, wait);
  return undefined;
}
