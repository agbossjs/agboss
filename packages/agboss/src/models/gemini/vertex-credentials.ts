import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { ConfigError } from "../../core/error-families/config-errors.js";

/**
 * A Google service-account key (#1518) as `VertexGeminiDriver({ credentials })` reads it: the JSON the
 * console downloads, held in a `secret(…)`. Every refusal names the field that is wrong and never a
 * byte of the input: `JSON.parse`'s own message quotes the text it failed on, so it is never shown, and
 * the cause of a failed key is not kept.
 */

/** What a token exchange needs of the key: who signs, with what, and where the token is asked for. */
export interface ServiceAccount {
  readonly clientEmail: string;
  readonly privateKey: KeyObject;
  readonly keyId: string | undefined;
  readonly tokenUri: string | undefined;
}

const refused = (reason: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({
    message: `VertexGeminiDriver credentials: ${reason} (the secret is not shown)`,
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON object of the secret; the parser's own message quotes its input, so it is dropped. */
function objectOf(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refused("the secret is not JSON");
  }
  if (!isRecord(parsed)) throw refused("the secret is not a JSON object");
  return parsed;
}

const textOf = (key: Record<string, unknown>, field: string): string => {
  const value = key[field];
  if (typeof value !== "string" || value === "") throw refused(`${field} is missing or not a text`);
  return value;
};

const optionalTextOf = (key: Record<string, unknown>, field: string): string | undefined => {
  const value = key[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") throw refused(`${field} is not a text`);
  return value;
};

/** The RSA private key of a PEM text; anything else — a public key, an EC key, a broken PEM — is refused. */
function rsaKeyOf(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw refused("private_key is not a PEM private key");
  }
  if (key.asymmetricKeyType !== "rsa") throw refused("private_key is not an RSA key");
  return key;
}

const PROBE = Buffer.from("agboss/vertex-credentials/probe");

/** Signs a probe and verifies it with the key's public half: a key that cannot sign is refused here, before any call. */
function assertSigns(key: KeyObject): void {
  let signed = false;
  try {
    signed = verify("RSA-SHA256", PROBE, createPublicKey(key), sign("RSA-SHA256", PROBE, key));
  } catch {
    signed = false;
  }
  if (!signed) throw refused("private_key cannot produce a valid RS256 signature");
}

/**
 * The service account of the secret's JSON: `client_email`, an RSA `private_key` that signs, and the
 * optional `private_key_id` and `token_uri`.
 * @throws ConfigError.ModelProvider naming the field that is wrong, never its value.
 */
export function serviceAccountOf(text: string): ServiceAccount {
  const key = objectOf(text);
  const clientEmail = textOf(key, "client_email");
  const privateKey = rsaKeyOf(textOf(key, "private_key"));
  assertSigns(privateKey);
  return {
    clientEmail,
    privateKey,
    keyId: optionalTextOf(key, "private_key_id"),
    tokenUri: optionalTextOf(key, "token_uri"),
  };
}
