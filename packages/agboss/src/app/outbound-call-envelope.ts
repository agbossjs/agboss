import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { StoreError } from "../core/error-families/store-errors.js";
import { CheckpointUnsealError, UnsealReason } from "../core/unseal-error.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import { parsedJson } from "../pii/parsed-json.js";

/** The texts of a stored outbound call that are no plain text (#1763): how an envelope is told, and what a row no key opens shows. */

/** The member that marks a stored text as an envelope: `{"$agboss-sealed":1,"d":"…"}`. */
const MARK = "$agboss-sealed";
/** The mark of a text that is not sealed but would read as an envelope: `{"$agboss-sealed":0,"plain":"…"}`. */
const PLAIN = 0;
/** The envelope `text` is, or `undefined` for a text that is none. */
function envelopeOf(text: string): object | undefined {
  const value = parsedJson(text)?.value;
  return typeof value === "object" && value !== null && MARK in value ? value : undefined;
}

/** How every envelope this version writes begins: a text that begins so and is none was cut or changed in the store. */
const BEGINS = `{"${MARK}":`;
const beginsAsEnvelope = (text: string): boolean => text.startsWith(BEGINS);

/** `text` written with no key: as it is, or wrapped when it would read as an envelope, whole or damaged. */
export const plainOf = (text: string): string =>
  envelopeOf(text) === undefined && !beginsAsEnvelope(text)
    ? text
    : JSON.stringify({ [MARK]: PLAIN, plain: text });

/** What a listed row that no key opens shows in place of each of its texts. */
const UNREADABLE =
  "<unreadable: the application's PII secret does not open it, it was stored unsealed, or it is damaged>";

/** A listed row that no key opens: marked, none of its sealed text shown. */
export const unreadableCallOf = (record: OutboundCallRecord): OutboundCallRecord => ({
  ...record,
  unreadable: true,
  request: UNREADABLE,
  ...(record.result === undefined ? {} : { result: UNREADABLE }),
  ...(record.failure === undefined ? {} : { failure: { ...record.failure, message: UNREADABLE } }),
});

/** What a sealed text is bound to: its call's row, and which of its texts it is. */
export interface SealSite extends Pick<
  OutboundCallRecord,
  "tenantId" | "rootExecutionId" | "name" | "idempotencyKey"
> {
  readonly part: "request" | "result" | "failure";
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The site as JSON, so no two sites read as one text. */
const aadOf = (site: SealSite): Buffer =>
  Buffer.from(
    JSON.stringify([
      site.tenantId,
      site.rootExecutionId,
      site.name,
      site.idempotencyKey,
      site.part,
    ]),
  );

const refused = (site: SealSite, reason: UnsealReason): CheckpointUnsealError =>
  new CheckpointUnsealError({
    reason,
    subject: "an outbound call",
    // what could not be opened, by name: never its text, never a key
    cause: new StoreError.UnreadableRecord({ record: "outbound call record", fields: site.part }),
  });

/** Why a text a key was tried on is no seal: it never was one, or it was and is damaged. */
const notSealed = (stored: string, envelope: object | undefined): UnsealReason =>
  (envelope === undefined && !beginsAsEnvelope(stored)) ||
  (envelope !== undefined && Reflect.get(envelope, MARK) === PLAIN)
    ? UnsealReason.Plain
    : UnsealReason.Malformed;

/** A text read with no key: what was written with none, never a seal, whole or damaged. */
function unsealedOf(site: SealSite, stored: string): string {
  const envelope = envelopeOf(stored);
  if (envelope === undefined) {
    if (beginsAsEnvelope(stored)) throw refused(site, UnsealReason.Malformed);
    return stored;
  }
  const plain: unknown = Reflect.get(envelope, "plain");
  if (Reflect.get(envelope, MARK) === PLAIN && typeof plain === "string") return plain;
  throw refused(
    site,
    typeof Reflect.get(envelope, "d") === "string" ? UnsealReason.KeyLost : UnsealReason.Malformed,
  );
}

/** `text` sealed under `key`, bound to `site`. */
export function sealedText(key: Buffer, site: SealSite, text: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadOf(site));
  const sealed = Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ [MARK]: 1, d: sealed.toString("base64") });
}

/** A stored text opened with the first of `keys` that opens it, or refused; with no key, what was written with none. */
export function openedText(keys: readonly Buffer[], site: SealSite, stored: string): string {
  if (stored === "") return stored;
  if (keys.length === 0) return unsealedOf(site, stored);
  const envelope = envelopeOf(stored);
  const sealed: unknown = envelope === undefined ? undefined : Reflect.get(envelope, "d");
  if (typeof sealed !== "string") throw refused(site, notSealed(stored, envelope));
  const raw = Buffer.from(sealed, "base64");
  for (const key of keys) {
    try {
      // bytes too few to hold an iv and a tag fail here too: no key opens them
      // Stryker disable next-line ObjectLiteral: equivalent — Node aes-256-gcm defaults authTagLength to 16 bytes (TAG_BYTES) and rejects 4..15 without it
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(aadOf(site));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      // the other key, if any: the text is never in an error
    }
  }
  throw refused(site, UnsealReason.KeyLost);
}

/** A stored call with each of its texts opened, as `openedText` does. */
export function openedCallOf(
  keys: readonly Buffer[],
  record: OutboundCallRecord,
): OutboundCallRecord {
  const { request, result, failure } = record;
  const opened = (part: SealSite["part"], stored: string): string =>
    openedText(keys, { ...record, part }, stored);
  return {
    ...record,
    request: opened("request", request),
    ...(result === undefined ? {} : { result: opened("result", result) }),
    ...(failure === undefined
      ? {}
      : { failure: { ...failure, message: opened("failure", failure.message) } }),
  };
}
