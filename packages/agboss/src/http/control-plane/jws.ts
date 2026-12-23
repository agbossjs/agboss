import {
  constants,
  createPublicKey,
  verify,
  type JsonWebKey,
  type KeyObject,
  type VerifyKeyObjectInput,
} from "node:crypto";

/**
 * A compact JWS read and verified with `node:crypto` alone (#1626): the asymmetric algorithms only —
 * `none` and the symmetric `HS*` are not in the table, so no header can select them.
 */

/** The largest token read (16 KB): over it the token is not looked at. */
export const MAX_TOKEN_LENGTH = 16 * 1024;

/** The shortest RSA modulus accepted, in bits. */
const MIN_RSA_BITS = 2048;

const BASE64URL = /^[A-Za-z0-9_-]+$/u;

/** How one algorithm verifies: the digest, the key type and curve its key must have, and the options `verify` takes. */
interface Algorithm {
  readonly digest: string | null;
  readonly kty: "RSA" | "EC" | "OKP";
  readonly crv?: string;
  readonly options: (key: KeyObject) => VerifyKeyObjectInput;
}

const pkcs1 = (key: KeyObject): VerifyKeyObjectInput => ({
  key,
  padding: constants.RSA_PKCS1_PADDING,
});
/** The salt of RSASSA-PSS is the digest's length (RFC 7518, 3.5): any other is refused. */
const pss =
  (saltLength: number) =>
  (key: KeyObject): VerifyKeyObjectInput => ({
    key,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength,
  });
const raw = (key: KeyObject): VerifyKeyObjectInput => ({ key, dsaEncoding: "ieee-p1363" });

const ALGORITHMS: Readonly<Record<string, Algorithm>> = {
  RS256: { digest: "sha256", kty: "RSA", options: pkcs1 },
  RS384: { digest: "sha384", kty: "RSA", options: pkcs1 },
  RS512: { digest: "sha512", kty: "RSA", options: pkcs1 },
  PS256: { digest: "sha256", kty: "RSA", options: pss(32) },
  ES256: { digest: "sha256", kty: "EC", crv: "P-256", options: raw },
  ES384: { digest: "sha384", kty: "EC", crv: "P-384", options: raw },
  EdDSA: { digest: null, kty: "OKP", crv: "Ed25519", options: raw },
};

/** A token taken apart: its header and payload, the signed bytes and the signature. */
export interface ParsedJwt {
  readonly header: Readonly<Record<string, unknown>>;
  readonly claims: Readonly<Record<string, unknown>>;
  readonly algorithm: string;
  readonly signed: Buffer;
  readonly signature: Buffer;
}

const objectOf = (segment: string): Record<string, unknown> | undefined => {
  // prettier-ignore
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
};

/**
 * A compact JWS taken apart; `undefined` when it is malformed, too long, names an algorithm outside
 * the table or a critical header the verifier does not know.
 */
export function parseJwt(token: string): ParsedJwt | undefined {
  if (token.length > MAX_TOKEN_LENGTH) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) return undefined;
  const [head, body, tail] = parts as [string, string, string];
  const header = objectOf(head);
  const claims = objectOf(body);
  if (header === undefined || claims === undefined) return undefined;
  const algorithm = header.alg;
  if (typeof algorithm !== "string" || !Object.hasOwn(ALGORITHMS, algorithm)) return undefined;
  if (header.crit !== undefined) return undefined;
  return {
    header,
    claims,
    algorithm,
    signed: Buffer.from(`${head}.${body}`),
    signature: Buffer.from(tail, "base64url"),
  };
}

/** Whether `jwk` may verify `algorithm`: its type and curve fit, it is for signatures, it names no other algorithm. */
export function isKeyFor(
  jwk: JsonWebKey & { use?: string; alg?: string },
  algorithm: string,
): boolean {
  const spec = ALGORITHMS[algorithm];
  if (spec === undefined || jwk.kty !== spec.kty) return false;
  if (spec.crv !== undefined && jwk.crv !== spec.crv) return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  return jwk.alg === undefined || jwk.alg === algorithm;
}

/** The key of a JWK; throws when it is not a usable public key (a private one, an RSA modulus under 2048 bits, any other malformed one). */
function publicKeyOf(jwk: JsonWebKey): KeyObject {
  if (Object.hasOwn(jwk, "d")) throw new TypeError();
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const { modulusLength = 0 } = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType === "rsa" && modulusLength < MIN_RSA_BITS) throw new TypeError();
  return key;
}

/** Whether the key `jwk` signed the token under its algorithm: a key that is unusable, or of another type, signed nothing. */
export function isSignedBy(jwt: ParsedJwt, jwk: JsonWebKey): boolean {
  try {
    // an algorithm outside the table has no spec: the catch says it signed nothing
    const spec = ALGORITHMS[jwt.algorithm] as Algorithm;
    return verify(spec.digest, jwt.signed, spec.options(publicKeyOf(jwk)), jwt.signature);
  } catch {
    return false;
  }
}
