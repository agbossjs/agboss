import { isOwnStoreError, SecretStoreError } from "../cloud/secret-request.js";
import type { SecretBinding } from "./secret-runtime.js";

/**
 * What a rotating secret says of a store's answer (#1619): the one property of a JSON payload a key takes, and
 * the text of a failure — the keys, the store, the secret's id and an HTTP status when the error has one; never the
 * payload, the store's body or the error's own message, which may quote either.
 */

/** The JSON object `payload` is; none for anything else. */
function objectOf(payload: string): object | undefined {
  try {
    const parsed: unknown = JSON.parse(payload);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    // no cause: the parser's message quotes the text
    return undefined;
  }
}

/** The key a binding that names none reads: the store's default one, else the only one; no guess among several. */
function impliedKeyOf(parsed: object, defaultKey: string | undefined): string | undefined {
  const keys = Object.keys(parsed);
  if (defaultKey !== undefined && keys.includes(defaultKey)) return defaultKey;
  return keys.length === 1 ? keys[0] : undefined;
}

/** A value a secret can be: a text that is not empty, or a whole number JSON's parser holds exactly (it rounds any other), as text. */
function textOf(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The one place that decides what a store's secret loses (#1619): the line break a file ends with, once. The value sent, compared
 * and scrubbed is then one value. Other white space is the secret's own; a key stored data is sealed under loses nothing (its
 * outer white space refuses the start: `assertSealingValuesApart`), and a variable of the process is read as it is.
 */
export const withoutLineEnd = (value: string): string => value.replace(/\r?\n$/, "");

/** The text of `payload` a binding reads: the whole text, or the string or number property `jsonKey` of a JSON object. */
export function valueOfPayload(
  payload: string,
  jsonKey: string | undefined,
  defaultKey?: string,
): string | undefined {
  if (jsonKey === undefined && defaultKey === undefined) return textOf(payload);
  const parsed = objectOf(payload);
  if (parsed === undefined) return undefined;
  const key = jsonKey ?? impliedKeyOf(parsed, defaultKey);
  if (key === undefined || !Object.hasOwn(parsed, key)) return undefined;
  return textOf(Reflect.get(parsed, key));
}

const statusOf = (error: unknown): string => {
  // the framework's own stores say why in a message made of their name and a status or a limit, never of an answer;
  // any other store's error says nothing: its message may quote what it was answered
  if (!(error instanceof SecretStoreError)) return "";
  if (error.status !== undefined)
    return Number.isInteger(error.status) ? " (status " + String(error.status) + ")" : "";
  return isOwnStoreError(error) ? " (" + error.message + ")" : "";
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
