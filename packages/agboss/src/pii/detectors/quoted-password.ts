import { SPACE } from "./boundary.js";
import { closedAt } from "./quoted-string.js";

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
