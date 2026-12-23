import type { IncomingMessage } from "node:http";
import { ControlPlaneAuthResult, type RejectedControlPlaneResult } from "./auth-result.js";

/** The `WWW-Authenticate` of a request that names no credentials. */
export const CHALLENGE = 'Bearer realm="agboss-control-plane"';
/** The `WWW-Authenticate` of a request whose credentials are not accepted. */
export const INVALID_CHALLENGE = `${CHALLENGE}, error="invalid_token"`;

/** What every refused credential is told, whatever was wrong with it: no oracle for a prober. */
export const NOT_AUTHENTICATED = "the credentials are not valid";

const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/u;

/** The refusal of a token that is not accepted: one text for every cause. */
export const invalidToken = (): RejectedControlPlaneResult =>
  ControlPlaneAuthResult.unauthenticated(NOT_AUTHENTICATED, { challenge: INVALID_CHALLENGE });

/** The refusal of a request that carries no credentials. */
export const missingToken = (): RejectedControlPlaneResult =>
  ControlPlaneAuthResult.unauthenticated("authentication is required", { challenge: CHALLENGE });

/**
 * The bearer token of a request: `none` when it names no `Authorization`, `invalid` when the header is
 * repeated, is not `Bearer <token68>` or holds anything but the token.
 */
export function bearerTokenOf(
  req: Pick<IncomingMessage, "headers" | "rawHeaders">,
): { readonly token: string } | "none" | "invalid" {
  const names = req.rawHeaders.filter((_, index) => index % 2 === 0);
  const count = names.filter((name) => name.toLowerCase() === "authorization").length;
  if (count === 0) return "none";
  const value = req.headers.authorization;
  if (count > 1 || value === undefined) return "invalid";
  const match = /^Bearer ([^ ]+)$/iu.exec(value);
  const token = match?.[1];
  return token !== undefined && TOKEN.test(token) ? { token } : "invalid";
}
