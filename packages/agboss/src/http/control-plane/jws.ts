import { constants, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * A compact JWS read and verified with `node:crypto` alone (#1626): the asymmetric algorithms only —
 * `none` and the symmetric `HS*` are not in the table, so no header can select them.
 */

/** The largest token read (16 KB): over it the token is not looked at. */
export const MAX_TOKEN_LENGTH = 16 * 1024;

/** The shortest RSA modulus accepted, in bits. */
const MIN_RSA_BITS = 2048;

const BASE64URL = /^[A-Za-z0-9_-]+$/u;

/** How one algorithm verifies: the digest, the key type and curve its key must have, the padding or encoding. */
interface Algorithm {
  readonly digest: string | null;
  readonly kty: "RSA" | "EC" | "OKP";
  readonly crv?: string;
  readonly pss?: true;
  readonly rsaDigestBytes?: number;
}

const ALGORITHMS: Readonly<Record<string, Algorithm>> = {
  RS256: { digest: "sha256", kty: "RSA" },
  RS384: { digest: "sha384", kty: "RSA" },
  RS512: { digest: "sha512", kty: "RSA" },
  PS256: { digest: "sha256", kty: "RSA", pss: true, rsaDigestBytes: 32 },
  ES256: { digest: "sha256", kty: "EC", crv: "P-256" },
  ES384: { digest: "sha384", kty: "EC", crv: "P-384" },
  EdDSA: { digest: null, kty: "OKP", crv: "Ed25519" },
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
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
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
  const algorithm = header?.alg;
  if (header === undefined || claims === undefined) return undefined;
  if (typeof algorithm !== "string" || !Object.hasOwn(ALGORITHMS, algorithm)) return undefined;
  if (header.crit !== undefined) return undefined;
  return {
    header,
    claims,
    algorithm,
    signed: Buffer.from(`${head}.${body}`, "ascii"),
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

/** The key of a JWK; `undefined` when it is not a usable public key (an RSA modulus under 2048 bits included). */
export function publicKeyOf(jwk: JsonWebKey): KeyObject | undefined {
  if (Object.hasOwn(jwk, "d")) return undefined;
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    const bits = key.asymmetricKeyDetails?.modulusLength;
    return key.asymmetricKeyType === "rsa" && (bits === undefined || bits < MIN_RSA_BITS)
      ? undefined
      : key;
  } catch {
    return undefined;
  }
}

/** Whether `key` signed the token under its algorithm. */
export function isSignedBy(jwt: ParsedJwt, key: KeyObject): boolean {
  const spec = ALGORITHMS[jwt.algorithm];
  if (spec === undefined) return false;
  const options =
    spec.kty === "RSA"
      ? {
          key,
          padding:
            spec.pss === true ? constants.RSA_PKCS1_PSS_PADDING : constants.RSA_PKCS1_PADDING,
          ...(spec.rsaDigestBytes === undefined ? {} : { saltLength: spec.rsaDigestBytes }),
        }
      : { key, dsaEncoding: "ieee-p1363" as const };
  try {
    return verify(spec.digest, jwt.signed, options, jwt.signature);
  } catch {
    return false;
  }
}
