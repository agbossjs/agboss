import { PiiKind } from "../kinds.js";
import { openWrittenAt, readingsOf, type Reading } from "../written-text.js";
import { runStart, SPACE, startAfter } from "./boundary.js";
import { PASSWORD_NAME } from "./formats.js";
import { openPrivateKeyAt } from "./private-key.js";
import { openQuotedPasswordAt } from "./quoted-password.js";

/**
 * The kinds a detector tells only once a later part of the value has arrived, and whose length, or the gap inside them, has
 * no bound (review 0.1.4, PR 1774): a text that ends in the middle of one holds no match, or not yet the one it will hold.
 * For each, the place such a value may have begun. A text still being said is never cut after it.
 *
 * The other formats need none: their patterns are bounded (a card, an IBAN, a phone: a few dozen characters), or match from
 * a short prefix on and only grow (an API key), so a cut inside them changes what the mask says.
 */

/** The longest address (RFC 5321 gives a path 256 characters): a longer run of its characters (base64, a digest) begins none. */
const ADDRESS_CAP = 256;

const OPEN_ADDRESS = new RegExp(
  `${runStart("A-Za-z0-9._%+-")}[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]*)?$`,
);
const OPEN_JWT = new RegExp(`${startAfter("\\w-")}eyJ[\\w-]*(?:\\.[\\w-]*){0,2}$`);
/** A password's name, its value not begun. */
const OPEN_NAME = new RegExp(`${PASSWORD_NAME}${SPACE}(?:[:=]${SPACE})?$`, "i");
const BEFORE_PASSWORD = new RegExp(`${PASSWORD_NAME}${SPACE}[:=]${SPACE}`, "gi");
const OPEN_COORDINATES = new RegExp(
  `${startAfter("\\w-")}-?\\d{1,2}\\.\\d{4,}(?:,${SPACE}(?:-?\\d{0,3}(?:\\.\\d*)?)?)?$`,
);

function openAddressAt(text: string): number {
  const at = text.search(OPEN_ADDRESS);
  return at < 0 ? at : Math.max(at, text.length - ADDRESS_CAP);
}

/** The formats whose signs, or whose name's, may be written as codes: where a value may have begun. */
const CODED_OPEN_AT = [
  [PiiKind.Email, openAddressAt],
  [PiiKind.Password, openPasswordAt],
] as const;

/** Where a value may have begun in one of the `readings`: its signs may be codes, the last of them not whole yet. */
function openCodedAt(readings: readonly Reading[], openAt: (text: string) => number): number {
  const places = readings.map(({ text, isCut, writtenAt }) => {
    const at = openAt(text);
    if (at >= 0) return writtenAt(at);
    return isCut ? writtenAt(text.length) : Infinity;
  });
  return Math.min(...places);
}

/**
 * A password's name before a value with no whitespace after it: the first characters of the value may read as another format's whole
 * value, so all of it waits.
 */
function openPasswordAt(text: string): number {
  // the text's last run of characters that are no whitespace begins here
  let tail = text.length;
  while (tail > 0 && /\S/.test(text.charAt(tail - 1))) tail -= 1;
  for (const name of text.matchAll(BEFORE_PASSWORD))
    if (name.index + name[0].length >= tail) return name.index;
  return text.search(OPEN_NAME);
}

/** The first of the places, a negative one being none. */
const firstOf = (...places: readonly number[]): number =>
  Math.min(...places.map((at) => (at < 0 ? Infinity : at)));

/** Where a value of the kind may have begun that the text ends inside; negative for none. */
const OPEN_AT: ReadonlyMap<PiiKind, (text: string) => number> = new Map<
  PiiKind,
  (text: string) => number
>([
  [PiiKind.PrivateKey, openPrivateKeyAt],
  [PiiKind.Jwt, (text) => text.search(OPEN_JWT)],
  [PiiKind.Email, openAddressAt],
  [PiiKind.Password, (text) => firstOf(openPasswordAt(text), openQuotedPasswordAt(text))],
  [PiiKind.GeoCoordinates, (text) => text.search(OPEN_COORDINATES)],
]);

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
  const coded = text.includes("\\") ? CODED_OPEN_AT.filter(([kind]) => kinds.has(kind)) : [];
  if (values.length === 0 && coded.length === 0) return Math.min(text.length, ...formats);
  const readings = [...readingsOf(text, true)];
  formats.push(...coded.map(([, openAt]) => openCodedAt(readings, openAt)));
  const known = values.map(({ value }) => openWrittenAt(text, readings, value));
  return Math.min(text.length, ...formats, ...known);
}
