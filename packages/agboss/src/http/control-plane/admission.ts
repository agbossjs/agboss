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
  readonly onError: ((error: unknown, req: IncomingMessage) => void) | undefined;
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
  if (expected !== undefined && expected !== principal.actor.id) {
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
