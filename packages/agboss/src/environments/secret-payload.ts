import { SecretStoreError } from "../cloud/secret-request.js";
import type { SecretBinding } from "./secret-runtime.js";

/**
 * What a rotating secret says of a store's answer (#1619): the one property of a JSON payload a key takes, and
 * the text of a failure — the keys, the store, the secret's id and an HTTP status when the error has one; never the
 * payload, the store's body or the error's own message, which may quote either.
 */

/** The text of `payload` a binding reads: the whole text, or the string or number property `jsonKey` of a JSON object. */
export function valueOfPayload(
  payload: string,
  jsonKey: string | undefined,
  defaultKey?: string | undefined,
): string | undefined {
  if (jsonKey === undefined && defaultKey === undefined)
    return payload === "" ? undefined : payload;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    // no cause: the parser's message quotes the text
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const keys = Object.keys(parsed);
  const key =
    jsonKey ?? (defaultKey !== undefined && keys.includes(defaultKey) ? defaultKey : keys[0]);
  // no key named and no default among several: no guess
  if (key === undefined || (jsonKey === undefined && key !== defaultKey && keys.length !== 1))
    return undefined;
  const value = Reflect.get(parsed, key) as unknown;
  if (typeof value === "string" && value !== "") return value;
  return typeof value === "number" ? String(value) : undefined;
}

const statusOf = (error: unknown): string => {
  // the framework's own stores say why in a message made of their name and a status or a limit, never of an answer;
  // any other store's error says nothing: its message may quote what it was answered
  if (!(error instanceof SecretStoreError)) return "";
  return error.status === undefined
    ? " (" + error.message + ")"
    : " (status " + String(error.status) + ")";
};

/** What a failure of the group of `bindings` says. */
export function failureText(bindings: readonly SecretBinding[], error: unknown): string {
  const [first] = bindings;
  return `${bindings.map((one) => one.key).join(", ")}: ${first?.provider.describes ?? "the store"} answered an error for ${first?.secretId ?? ""}${statusOf(error)}`;
}

/** What a payload no binding of the group can read says. */
export function unusableText(binding: SecretBinding): string {
  const property = binding.jsonKey === undefined ? "" : ` (#${binding.jsonKey})`;
  return `${binding.key}: ${binding.provider.describes} answered no usable value for ${binding.secretId}${property}`;
}
