import { sign } from "node:crypto";
import type { ServiceAccount } from "./vertex-credentials.js";

/**
 * The assertion of a service account (#1518), with no SDK: an RS256 JWT signed with `node:crypto`. `GcpTokenSource`
 * (`cloud/gcp-auth.ts`) exchanges it at the token endpoint, over the connection's raw transport (#1618).
 */

export const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
/** The lifetime of an assertion, the longest Google takes. */
const ASSERTION_SECONDS = 3600;

const base64Url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/** The signed assertion for `audience`, issued at `issuedAt` (epoch seconds). */
export function signedAssertion(
  account: ServiceAccount,
  audience: string,
  issuedAt: number,
  scope: string,
): string {
  // a key with no id has no `kid`: `JSON.stringify` leaves out what is `undefined`
  const header = { alg: "RS256", typ: "JWT", kid: account.keyId };
  const claims = {
    iss: account.clientEmail,
    scope,
    aud: audience,
    iat: issuedAt,
    exp: issuedAt + ASSERTION_SECONDS,
  };
  const input = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  return `${input}.${base64Url(sign("RSA-SHA256", Buffer.from(input), account.privateKey))}`;
}
