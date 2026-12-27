import { parsedJson } from "./parsed-json.js";

/**
 * How a text is read for `sensitive` fields (#1763): as data when it is JSON as a whole, else searched for their names; one too
 * long, too deep or written to get past the search is not read at all, and is hidden whole.
 */

/** Whether a text names a sensitive field (`namedIn`). */
type IsNamedIn = (text: string) => boolean;

/** What a text shows when it may hold a sensitive field and is not read as data: nothing of it. */
export const HIDDEN_TEXT = "<hidden: it may hold a sensitive field>";

/** The longest text that is read; a longer one is hidden whole. */
const MAX_TEXT_LENGTH = 1_048_576;

/** How many JSON texts, one inside the other, are read; one deeper is hidden whole. */
const MAX_NESTED_TEXTS = 8;

/**
 * How many objects and lists, one inside the other, are walked, the ones of a JSON text inside another counted on; what is
 * deeper is hidden whole. A walk takes a few calls a level: far from the thousands of levels that overflow a stack, also
 * where the walk begins deep inside one.
 */
export const MAX_LEVELS = 200;

/** Whether the JSON `text` opens more objects and lists, one inside the other, than are walked: found without a walk. */
function isTooDeep(text: string): boolean {
  let level = 0;
  // the texts of the JSON are stepped over: a bracket in one opens nothing
  for (const [sign] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[[\]{}]/gu)) {
    if (sign === "[" || sign === "{") level += 1;
    if (sign === "]" || sign === "}") level -= 1;
    if (level > MAX_LEVELS) return true;
  }
  return false;
}

/** Whether `text` is written as JSON of an object, a list or a text. */
const isDataLike = (text: string): boolean => /^\s*["[{]/u.test(text);

/** The object, list or text that `text` is the JSON of, as a whole. */
export const dataIn = (text: string): { readonly value: unknown } | undefined =>
  isDataLike(text) ? parsedJson(text) : undefined;

/** How many keys `value` has, at every depth. */
function keysIn(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const items: readonly unknown[] = Object.values(value);
  const own = Array.isArray(value) ? 0 : items.length;
  return items.reduce<number>((sum, item) => sum + keysIn(item), own);
}

/** Whether parsing the JSON `text` to `value` dropped a key given twice, whose first value no walk over `value` sees. */
export function hasDroppedKey(text: string, value: unknown): boolean {
  // each text of the JSON in turn, a key with the colon after it
  const texts = text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/gu);
  return [...texts].filter(([, colon]) => colon !== undefined).length !== keysIn(value);
}

/**
 * What a text that is no JSON is not read with, judged as it is written: an escape whose backslash is escaped, the
 * escapes of other languages (`\u{63}`, `\U00000063`), and one that writes a character an escape or a common name is made of.
 */
const isEscapedTwice = (text: string): boolean =>
  /\\\\(?:u[\da-f]{4}|x[\da-f]{2})|\\u\{|\\U[\dA-F]{8}/iu.test(text);
const ESCAPE = /\\(?:u([\da-f]{4})|x([\da-f]{2}))/giu;
const charOf = (long: string | undefined, short: string | undefined): string =>
  // Stryker disable next-line StringLiteral: equivalent: ESCAPE always matches either `long` or `short`
  String.fromCharCode(parseInt(long ?? short ?? "", 16));

/**
 * Whether a text that is no JSON may have one of `names` in it: as a key or in a sentence, in any spelling (`namedIn`).
 *
 * One pass of decoding is enough: an escape is a backslash, `u` or `x`, hexadecimal digits and, in some languages, a brace. A
 * text where an escape writes any of these, or has an escaped backslash, is given up before anything is decoded, so what
 * the pass decodes is no part of another escape and leaves none.
 */
function mayName(isNamedIn: IsNamedIn, text: string): boolean {
  if (isEscapedTwice(text)) return true;
  const written = [...text.matchAll(ESCAPE)].map(([, long, short]) => charOf(long, short));
  if (written.some((char) => /[\w\\{}-]/u.test(char))) return true;
  return isNamedIn(text.replace(ESCAPE, (_, long?: string, short?: string) => charOf(long, short)));
}

/** What a text is: data, read; `true` when it may hold a sensitive field and is not read; `false` when it holds none. */
export function readText(
  isNamedIn: IsNamedIn,
  text: string,
  depth: number,
): { readonly value: unknown } | boolean {
  if (text.length > MAX_TEXT_LENGTH) return true;
  if (isDataLike(text) && (depth >= MAX_NESTED_TEXTS || isTooDeep(text))) return true;
  return dataIn(text) ?? mayName(isNamedIn, text);
}
