import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ControlPlaneAuthKind,
  isControlPlaneAuthResult,
  type ControlPlaneAuthenticatorHandler,
} from "./auth-result.js";
import { sendError } from "./refusal.js";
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
  /** What a stranger may try: one token of its address's per refused credential. */
  readonly failures: TokenBuckets | undefined;
  /** Where a request comes from, as the host trusts it: the socket's address unless the host says otherwise. */
  readonly clientAddress: (req: IncomingMessage) => string;
  readonly onError: ((error: unknown, req: IncomingMessage) => void) | undefined;
}

/**
 * Whether a refused credential is one too many from its address — answered `429` then, in place of the `401` or `403`.
 * The token is taken in the same turn the answer is judged, so parallel attempts cannot overshoot the burst; a caller
 * whose credential is accepted is never counted, so a stranger behind the same proxy cannot lock it out.
 */
function refusedTooOften(admission: Admission, req: IncomingMessage, res: ServerResponse): boolean {
  const wait = admission.failures?.take(admission.clientAddress(req));
  if (wait === undefined) return false;
  sendError(res, 429, "control.rate-limited", "too many requests", { "retry-after": String(wait) });
  return true;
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
  if (answer.kind !== ControlPlaneAuthKind.Authenticated && refusedTooOften(admission, req, res))
    return undefined;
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
