import { parsedJson } from "../pii/parsed-json.js";
import { HIDDEN_ERROR_TEXT } from "../pii/sensitive-names.js";
import type { TraceMask } from "./types.js";

/**
 * The errors a run's state keeps (#1763), in a span's texts: a failed branch's or a child's record holds the error's text
 * and its causes', which may quote a `sensitive` field of any workflow of the application, as the error itself may.
 */

/** The record of an error as the framework writes it, whole or as a step's short one. */
const isErrorRecord = (value: object): boolean =>
  "code" in value &&
  "message" in value &&
  typeof value.code === "string" &&
  typeof value.message === "string";

/** `value` with the text and the details of every error record in it hidden: its class, code and place stay. */
function withoutErrorTexts(value: unknown): unknown {
  if (typeof value === "string") return hiddenIn(value);
  if (Array.isArray(value)) return value.map(withoutErrorTexts);
  if (typeof value !== "object" || value === null) return value;
  const isError = isErrorRecord(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]: [string, unknown]) => [
      key,
      isError && (key === "message" || key === "details")
        ? HIDDEN_ERROR_TEXT
        : withoutErrorTexts(item),
    ]),
  );
}

/** A text that is JSON as a whole, its errors' texts hidden; any other as it is. */
function hiddenIn(text: string): string {
  if (!text.includes("message")) return text;
  const data = /^\s*["[{]/u.test(text) ? parsedJson(text) : undefined;
  return data === undefined ? text : JSON.stringify(withoutErrorTexts(data.value));
}

/** The mask of every span of an application with a `sensitive` field, before its workflows' own. */
export const ERROR_RECORDS_MASK: TraceMask = {
  hidden: hiddenIn,
  traceData: (data) => Promise.resolve(data),
};
