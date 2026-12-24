import type { AuthModel } from "./openapi-auth.js";
import type { OperationModel } from "./openapi-spec.js";

/** What the generated tests expect of the credentials a client sends (#1625). */

/** What the generated tests set the API's secrets to. */
export const SECRET = "test-secret-value";

/** The bearer token the stubbed token endpoint, or the stubbed token port, gives. */
export const TOKEN = "test-token";

/** The credential headers the client sends for `auth`, as a test expects them (lower-case names). */
export function authHeaders(auth: readonly AuthModel[]): [string, string][] {
  // a signed call's `authorization` is the signature: another scheme's would be overwritten by it
  const signed = auth.some((a) => a.kind === "sigv4");
  const pairs = auth.flatMap((a): [string, string][] => {
    if (a.kind === "bearer") return [["authorization", `Bearer ${SECRET}`]];
    if (a.kind === "oauth2" || a.kind === "oidc") return [["authorization", `Bearer ${TOKEN}`]];
    if (a.kind === "basic")
      return [["authorization", `Basic ${Buffer.from(SECRET).toString("base64")}`]];
    return a.kind === "header" ? [[(a.parameter ?? "").toLowerCase(), SECRET]] : [];
  });
  if (signed) return [...new Map(pairs.filter(([name]) => name !== "authorization")).entries()];
  // two schemes that write the same header: the client's last one wins, and an object literal says each key once
  return [...new Map(pairs).entries()];
}

/** The schemes a call of the operation applies: the document's, or the ones the operation names (none for a public one). */
export const usedBy = (op: OperationModel, auth: readonly AuthModel[]): readonly AuthModel[] =>
  op.security === undefined
    ? auth
    : auth.filter((one) => op.security?.includes(one.scheme) === true);

/** The expectation of a SigV4-signed call: the date, and an `authorization` whose scope names the key id, the region and the service. */
export const signatureExpectations = (auth: readonly AuthModel[]): string[] =>
  auth.flatMap((a) =>
    a.aws === undefined
      ? []
      : [
          `/^AWS4-HMAC-SHA256 Credential=${SECRET}\\/\\d{8}\\/${a.aws.regionDefault}\\/execute-api\\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/u`,
        ],
  );
