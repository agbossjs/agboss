import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import { parsedJson } from "../pii/parsed-json.js";

/** The texts of a stored outbound call that are no plain text (#1763): how an envelope is told, and what a row no key opens shows. */

/** The member that marks a stored text as an envelope: `{"$agboss-sealed":1,"d":"…"}`. */
export const MARK = "$agboss-sealed";
/** The mark of a text that is not sealed but would read as an envelope: `{"$agboss-sealed":0,"plain":"…"}`. */
export const PLAIN = 0;
/** The envelope `text` is, or `undefined` for a text that is none: a call recorded before calls were sealed. */
export function envelopeOf(text: string): object | undefined {
  const value = parsedJson(text)?.value;
  return typeof value === "object" && value !== null && MARK in value ? value : undefined;
}

/** `text` written with no key: as it is, or wrapped when it would read as an envelope that no key ever opens. */
export const plainOf = (text: string): string =>
  envelopeOf(text) === undefined ? text : JSON.stringify({ [MARK]: PLAIN, plain: text });

/** What a listed row that no key opens shows in place of each of its texts. */
const UNREADABLE = "<unreadable: the application's PII secret does not open it>";

/** A listed row that no key opens: marked, none of its sealed text shown. */
export const unreadableCallOf = (record: OutboundCallRecord): OutboundCallRecord => ({
  ...record,
  unreadable: true,
  request: UNREADABLE,
  ...(record.result === undefined ? {} : { result: UNREADABLE }),
  ...(record.failure === undefined ? {} : { failure: { ...record.failure, message: UNREADABLE } }),
});
