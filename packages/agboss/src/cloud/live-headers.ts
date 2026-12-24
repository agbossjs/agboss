import { Secret } from "../environments/secret.js";
import type { SentSecret } from "../models/secret-refusals.js";

/**
 * The headers an MCP server or an A2A agent declares (#1619), as they are at each request: a secret a cloud store rotates is
 * revealed when the request is made, never kept as text. What was revealed is remembered with the headers it was put in, so an
 * answer is told to the very values the request carried.
 */

/** The secrets in headers `declaredHeadersOf` made, with the values they were given. */
const sentWith = new WeakMap<object, readonly SentSecret[]>();

/** The secrets revealed for `headers`; none for headers made anywhere else. */
export const secretsIn = (headers: object): readonly SentSecret[] => sentWith.get(headers) ?? [];

/** `headers`, made of `declared` and others over it: the secrets of `declared` are remembered with them. */
export function withSecretsOf(
  headers: Record<string, string>,
  declared: object,
): Record<string, string> {
  sentWith.set(headers, secretsIn(declared));
  return headers;
}

/** The secret of a declared value, and what its header puts before it: `Bearer ` for `bearer(…)`. */
function secretOf(value: unknown): { readonly secret: unknown; readonly scheme: string } {
  const isBearer =
    typeof value === "object" && value !== null && Reflect.get(value, "kind") === "bearer";
  return isBearer
    ? { secret: Reflect.get(value, "secret"), scheme: "Bearer " }
    : { secret: value, scheme: "" };
}

/**
 * The texts of `declared` — texts, secrets, `bearer(…)` of one, their references read — at this moment; an unset optional one is
 * left out. The secret of `Authorization` is the credential a refusal is about, any other is a header beside it.
 */
export function declaredHeadersOf(
  declared: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const texts: [string, string][] = [];
  const sent: SentSecret[] = [];
  for (const [name, declaredValue] of Object.entries(declared)) {
    const { secret, scheme } = secretOf(declaredValue);
    if (secret instanceof Secret) {
      const value = secret.reveal();
      texts.push([name, scheme + value]);
      sent.push({ secret, value, isHeader: name.toLowerCase() !== "authorization" });
    } else if (typeof secret === "string") texts.push([name, scheme + secret]);
  }
  const headers = Object.fromEntries(texts);
  sentWith.set(headers, sent);
  return headers;
}
