import { SPACE } from "./boundary.js";

/**
 * A password as JSON writes it: `"password": "…"` (spec answer r3). The value may hold anything — whitespace, commas, quotes — and ends
 * at its closing quote. JSON is often a string inside other JSON, where every quote has backslashes before it, so the closing quote is
 * the one that is written as deep as the opening one: found by counting backslashes, in one pass, with no parser.
 */

/** A quote and the backslashes before it; an encoder may write the quote itself as an escape. */
const QUOTE = String.raw`\\*(?:"|(?<=\\)(?:u0022|x22))`;
/** The name in quotes. */
const NAME = String.raw`(?:"|\\(?:u0022|x22))(?:password|passwd|pwd)`;

/** Up to where the value begins: its end is `quotedValueEndOf`'s to tell. */
export const QUOTED_PASSWORD = new RegExp(
  `${NAME}${QUOTE}${SPACE}:${SPACE}${QUOTE}(?<value>)`,
  "dgi",
);

/** The name in quotes at the end of a text, the value's opening quote not whole yet. */
const OPEN_NAME = new RegExp(
  String.raw`${NAME}(?:${QUOTE}${SPACE}(?::${SPACE})?)?(?:\\+(?:u[0-9A-Fa-f]{0,3}|x[0-9A-Fa-f]?)?)?$`,
  "i",
);

/** One quote as it is written: how many backslashes stand before it, and whether it is an escape's code itself. */
interface WrittenQuote {
  readonly slashes: number;
  readonly isCode: boolean;
}

const CODES = ["u0022", "x22"];

/** The quote before the value that begins at `start`. */
function openingQuoteOf(text: string, start: number): WrittenQuote {
  const code = CODES.find((each) => text.endsWith(each, start));
  const end = start - (code?.length ?? 1);
  let at = end;
  while (text.charAt(at - 1) === "\\") at -= 1;
  return { slashes: end - at, isCode: code !== undefined };
}

/** How many strings deep a quote is written that ends its own string: each string around it doubles the backslashes and adds one. */
function depthOf({ slashes, isCode }: WrittenQuote): number {
  let [depth, left, isStillCode] = [0, slashes, isCode];
  while (isStillCode && left > 0) {
    isStillCode = left % 2 === 0;
    left = Math.floor(left / 2);
    depth += 1;
  }
  return depth + Math.floor(Math.log2(left + 1));
}

/**
 * The string a quote ends, as a depth, for a value written `depth` strings deep: the value's own, or one around it (the value was cut
 * off there). None for a quote the value holds.
 */
function endedBy({ slashes, isCode }: WrittenQuote, depth: number): number | undefined {
  let [left, isStillCode] = [slashes, isCode];
  for (let level = 0; level < depth; level += 1) {
    const isEscaped = left % 2 === 1;
    if (!isStillCode && !isEscaped) return level;
    // the code of an escape is the quote one string further in; with its backslash escaped it is still a code there
    if (isEscaped) isStillCode = false;
    left = Math.floor(left / 2);
    if (isStillCode && left === 0) return undefined;
  }
  return isStillCode || left % 2 === 1 ? undefined : depth;
}

/** The quote written at `at`, `slashes` backslashes before it; none when no quote is there. */
function quoteAt(text: string, at: number, slashes: number): WrittenQuote | undefined {
  if (text.charAt(at) === '"') return { slashes, isCode: false };
  return slashes > 0 && CODES.some((code) => text.startsWith(code, at))
    ? { slashes, isCode: true }
    : undefined;
}

/** Where the value that begins at `start` ends: before its closing quote and that quote's backslashes; none when it is cut off. */
function closedAt(text: string, start: number): number | undefined {
  const opening = openingQuoteOf(text, start);
  const depth = depthOf(opening);
  let slashes = 0;
  for (let at = start; at < text.length; at += 1) {
    if (text.charAt(at) === "\\") {
      slashes += 1;
      continue;
    }
    const quote = quoteAt(text, at, slashes);
    const ended = quote === undefined ? undefined : endedBy(quote, depth);
    if (ended !== undefined)
      return at - Math.min(slashes, ended === depth ? opening.slashes : 2 ** ended - 1);
    slashes = 0;
  }
  return undefined;
}

/** Where a quoted value ends: at its closing quote, at the text's end when it is cut off. */
export const quotedValueEndOf = (text: string, start: number): number =>
  closedAt(text, start) ?? text.length;

/** Where the name begins of a quoted password the text ends inside; negative for none. */
export function openQuotedPasswordAt(text: string): number {
  const names = new RegExp(QUOTED_PASSWORD.source, QUOTED_PASSWORD.flags);
  for (let match = names.exec(text); match !== null; match = names.exec(text)) {
    const end = closedAt(text, names.lastIndex);
    if (end === undefined) return match.index;
    // a name inside the value is a part of it
    names.lastIndex = Math.max(end, names.lastIndex);
  }
  return text.search(OPEN_NAME);
}
