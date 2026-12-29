import { createHmac, randomBytes } from "node:crypto";
import { workTenantId } from "../flow/context/tenant-scope.js";
import { PiiKeyPurpose, tenantDigestOf } from "./key-hierarchy.js";
import { TOKEN_FORM } from "./mask-forms.js";

/**
 * The tokens of `tokenize()` (#120 S38): `<email:7f3a91c2d4e5b608>` — the first hex digits of the
 * HMAC-SHA256 of the normalised value under the pseudonym key derived from the policy's
 * `secret` (#1269: `PiiKeyPurpose.Pseudonym`, never the key itself) and the tenant of the work at hand
 * (`workTenantId`), so one value is one token everywhere within a tenant, and another one at another tenant.
 * The token → value map is the execution's `piiTokens` channel (in its checkpoint);
 * only these tokens are revealed, `mask()` / `mask()` are one-way.
 */

/**
 * A new random key for field tokens: an instance's when the application sets no PII secret
 * (#120 S94), and each root execution's then (#334).
 */
export const newPiiKey = (): string => randomBytes(32).toString("hex");

/** Token → the value it stands for (the `piiTokens` channel). */
export type PiiTokenMap = Readonly<Record<string, string>>;

/** A token in text: `<label:hex>`. */
const TOKEN = new RegExp(TOKEN_FORM, "gu");

/** 64 bits: two calls or branches that run at once do not see each other's tokens, so no two values may meet on one. */
export const SHORT = 16;

/** The value as hashed: NFC, trimmed; emails lower-cased; numbers without separators. */
export function normalisedValue(label: string, value: string): string {
  const text = value.normalize("NFC").trim();
  if (label === "email") return text.toLowerCase();
  if (/^[+\d\s().-]+$/.test(text)) return text.replace(/[\s().-]/g, "");
  return text.replace(/\s+/g, " ");
}

/** The HMAC-SHA256 of `text` under `key`, in hex: a business key's handle and a fingerprint are made of it (never a token, #1269). */
export const keyedDigestOf = (key: string, text: string): string =>
  createHmac("sha256", key).update(text).digest("hex");

/** The digest a token of the value is cut from. */
const digestOf = (key: string, normalised: string): string =>
  tenantDigestOf(key, PiiKeyPurpose.Pseudonym, workTenantId(), normalised);

/**
 * The token `known` already holds for the value under `key`: key rotation (`previousSecret`) looks
 * under the key rotated out, so a thread that holds `<email:ab12cd34ef56ab78>` keeps one token for that
 * value and a model that sees it twice sees one token. None when `known` holds none.
 */
function heldToken(
  label: string,
  normalised: string,
  key: string,
  known: PiiTokenMap,
): string | undefined {
  const digest = digestOf(key, normalised);
  for (let length = SHORT; length <= digest.length; length += 2) {
    const token = `<${label}:${digest.slice(0, length)}>`;
    const held = known[token];
    if (held !== undefined && normalisedValue(label, held) === normalised) return token;
  }
  return undefined;
}

/**
 * The token of a value: the shortest prefix (16 hex digits and up, by two) that does not stand for another
 * value in `known` — one token per value within an execution; the whole digest (64 digits, reached from 16
 * by twos) when every shorter prefix is taken, even if it is too (an HMAC-SHA256 collision).
 */
export function tokenOf(
  label: string,
  value: string,
  key: string,
  known: PiiTokenMap,
  previousKey?: string,
): string {
  const normalised = normalisedValue(label, value);
  // a thread's token for this value stays its token: under the key, else under the key rotated out
  const held =
    heldToken(label, normalised, key, known) ??
    (previousKey === undefined ? undefined : heldToken(label, normalised, previousKey, known));
  if (held !== undefined) return held;
  const digest = digestOf(key, normalised);
  for (let length = SHORT; ; length += 2) {
    const token = `<${label}:${digest.slice(0, length)}>`;
    // a prefix that stands for this very value was found by `heldToken`: one that is held stands for another
    const isFree = known[token] === undefined;
    if (isFree || length === digest.length) return token;
  }
}

/** Text with its known tokens replaced by their values, and the tokens it has that the map does not know. */
export interface RevealedText {
  readonly text: string;
  readonly unknownTokens: readonly string[];
}

/** Replaces every known token by its value; unknown ones stay and are listed. */
export function revealedText(text: string, tokens: PiiTokenMap): RevealedText {
  const unknownTokens: string[] = [];
  const revealed = text.replace(TOKEN, (token) => {
    const value = tokens[token];
    if (value !== undefined) return value;
    unknownTokens.push(token);
    return token;
  });
  return { text: revealed, unknownTokens };
}

/** The `piiTokens` reducer: tokens are deterministic, so maps merge by key (branches, children). */
export const mergeTokens = (left: PiiTokenMap, right: PiiTokenMap): Record<string, string> => ({
  ...left,
  ...right,
});
