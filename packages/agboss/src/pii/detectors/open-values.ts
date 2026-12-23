import { PiiKind } from "../kinds.js";
import { PRIVATE_KEY } from "./formats.js";

/**
 * The kinds a detector tells only once a later part of the value has arrived, and whose length, or the gap inside them, has
 * no bound (review 0.1.4, PR 1774): a text that ends in the middle of one holds no match, or not yet the one it will hold.
 * For each, the place such a value may have begun. A text still being said is never cut after it.
 *
 * The other formats need none: their patterns are bounded (a card, an IBAN, a phone: a few dozen characters), or match from
 * a short prefix on and only grow (an API key, a password's value), so a cut inside them changes what the mask says.
 */

/** A header still being said (`-----BEGIN RSA PRIV`), or whole with nothing after it. */
const PARTIAL_HEADER = /-----BEGIN [A-Z ]*-{0,5}$/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----$/;

function openPrivateKeyAt(text: string): number {
  for (const block of text.matchAll(PRIVATE_KEY))
    if (!PRIVATE_KEY_END.test(block[0])) return block.index;
  return text.search(PARTIAL_HEADER);
}

/** Where a value of the kind may have begun that the text ends inside; negative for none. */
const OPEN_AT: ReadonlyMap<PiiKind, (text: string) => number> = new Map<
  PiiKind,
  (text: string) => number
>([
  [PiiKind.PrivateKey, openPrivateKeyAt],
  [PiiKind.Jwt, (text) => text.search(/(?<![\w-])eyJ[\w-]*(?:\.[\w-]*){0,2}$/)],
  [
    PiiKind.Email,
    (text) => text.search(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]*)?$/),
  ],
  [PiiKind.Password, (text) => text.search(/\b(?:password|passwd|pwd)\b\s*(?:[:=]\s*)?$/i)],
  [
    PiiKind.GeoCoordinates,
    (text) => text.search(/(?<![\w-])-?\d{1,2}\.\d{4,}(?:,\s*(?:-?\d{0,3}(?:\.\d*)?)?)?$/),
  ],
]);

/** Where `text` may end inside the known value `value`: the longest end of the text the value begins with. */
function openValueAt(text: string, value: string): number {
  for (let at = Math.max(0, text.length - value.length + 1); at < text.length; at += 1)
    if (value.startsWith(text.slice(at))) return at;
  return text.length;
}

/**
 * Where the first value begins that `text` may end inside and that cannot be told yet: a format of `kinds`, or one of the
 * known `values` said in part; the text's length when there is none. What a project's own detector has yet to tell is not
 * known here.
 */
export function openAtOf(
  text: string,
  kinds: ReadonlySet<PiiKind>,
  values: readonly { readonly value: string }[],
): number {
  const formats = [...OPEN_AT].flatMap(([kind, openAt]) => {
    const at = kinds.has(kind) ? openAt(text) : -1;
    return at < 0 ? [] : [at];
  });
  return Math.min(text.length, ...formats, ...values.map(({ value }) => openValueAt(text, value)));
}
