/**
 * A text as JSON writes it (#1774): in a tool's result a line break of a value is `\n`, a quote `\"`, an accented letter perhaps
 * `\u00e9`, and once more escaped where the JSON is a string inside other JSON. A value known by what it is, not by its form — a
 * `sensitive` one, one a detection model names — is looked for in the text as it stands and in what it reads as when its escapes are
 * undone, one string after another.
 */

/** The strings inside strings that are read: past them an escape stays as it stands, so a text made to nest costs a few passes. */
const DEEPEST = 8;

const LETTERS: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
};
/** One escape of JSON or code; a backslash before any other letter is itself. */
const ESCAPE = /\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|(["'\\/nrtbfv]))/g;
/** A sign of ASCII written as a code (`\u002B`), or a code whose backslash is one. */
const CODED_SIGN = /\\(?:u00[2-7][0-9A-Fa-f]|x[2-7][0-9A-Fa-f])/;

/** Whether a sign or a letter of the text is written as a code: what makes a value's own characters read otherwise. */
export const hasCodedSign = (text: string): boolean => CODED_SIGN.test(text);

/** An escape the text ends inside. */
const OPEN_ESCAPE = /\\(?:u[0-9A-Fa-f]{0,3}|x[0-9A-Fa-f]?)?$/;

/**
 * A text with its escapes undone `depth` times, and where each of its characters begins in the text as it is written. Of a text still
 * being said it ends before an escape that is not whole (`isCut`): what that one stands for is not told.
 */
export interface Reading {
  readonly text: string;
  readonly depth: number;
  readonly isCut: boolean;
  /** The place in the written text of the character at `at`; of the text's length, the written text's. */
  readonly writtenAt: (at: number) => number;
}

const charOf = (match: RegExpExecArray): string => {
  // Stryker disable next-line StringLiteral: equivalent: when `unicode` and `hex` are undefined, ESCAPE matched `letter`
  const [, unicode, hex, letter = ""] = match;
  const code = unicode ?? hex;
  return code === undefined
    ? (LETTERS[letter] ?? letter)
    : String.fromCharCode(Number.parseInt(code, 16));
};

/** The reading with one more string undone; none when it has no escape. `isOpen`: more of the text is to come. */
function undone({ text, depth, isCut, writtenAt }: Reading, isOpen: boolean): Reading | undefined {
  const parts: string[] = [];
  // after each escape: where the next character stands undone, and in the reading before
  const undoneAt: number[] = [0];
  const readAt: number[] = [0];
  let [from, length] = [0, 0];
  for (const match of text.matchAll(ESCAPE)) {
    const char = charOf(match);
    parts.push(text.slice(from, match.index), char);
    length += match.index - from;
    // the escape itself is one character that begins at its backslash
    undoneAt.push(length + 1);
    from = match.index + match[0].length;
    readAt.push(from);
    length += 1;
  }
  const rest = text.slice(from);
  const cut = isOpen ? rest.search(OPEN_ESCAPE) : -1;
  if (parts.length === 0 && cut < 0) return undefined;
  parts.push(cut < 0 ? rest : rest.slice(0, cut));
  return {
    text: parts.join(""),
    depth: depth + 1,
    isCut: isCut || cut >= 0,
    writtenAt: (at) => {
      const run = lastUpTo(undoneAt, at);
      const place = (readAt[run] ?? 0) + at - (undoneAt[run] ?? 0);
      return writtenAt(place);
    },
  };
}

/** The index of the last of `places` (ascending) that is not past `at`. */
function lastUpTo(places: readonly number[], at: number): number {
  let [low, high] = [0, places.length - 1];
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if ((places[middle] ?? 0) <= at) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The text as it stands, then with its escapes undone once, twice and so on, while it has any. */
export function* readingsOf(text: string, isOpen = false): Generator<Reading> {
  let reading: Reading | undefined = { text, depth: 0, isCut: false, writtenAt: (at) => at };
  while (reading !== undefined) {
    yield reading;
    reading =
      // Stryker disable next-line StringLiteral: equivalent — undone() requires a backslash in text and returns undefined otherwise
      reading.depth < DEEPEST && reading.text.includes("\\") ? undone(reading, isOpen) : undefined;
  }
}

/** A place a value stands at in the written text; `written` when its own characters are escaped there. */
export interface WrittenPlace {
  readonly start: number;
  readonly end: number;
  readonly written?: WrittenValue;
}

/** What a value written with escapes is, and how many strings deep it is written. */
export interface WrittenValue {
  readonly value: string;
  readonly depth: number;
}

/** A range of a reading as a place in the written text. */
export function placeOf(text: string, reading: Reading, start: number, end: number): WrittenPlace {
  const place = { start: reading.writtenAt(start), end: reading.writtenAt(end) };
  const value = reading.text.slice(start, end);
  return text.slice(place.start, place.end) === value
    ? place
    : { ...place, written: { value, depth: reading.depth } };
}

/** Every place `value` stands at in one of the readings of `text`, each once. */
export function placesOf(text: string, readings: Iterable<Reading>, value: string): WrittenPlace[] {
  const found = new Map<string, WrittenPlace>();
  for (const reading of readings)
    for (let at = reading.text.indexOf(value); at >= 0; at = reading.text.indexOf(value, at + 1)) {
      const place = placeOf(text, reading, at, at + value.length);
      const range = `${String(place.start)}:${String(place.end)}`;
      if (!found.has(range)) found.set(range, place);
    }
  return [...found.values()];
}

/** The text in small letters with every run of whitespace one space, and where each of its characters begins in `text`. */
function folded(text: string): { readonly text: string; readonly at: readonly number[] } {
  const chars: string[] = [];
  const at: number[] = [];
  // Stryker disable next-line BooleanLiteral: equivalent — namedPlacesOf trims value so leading whitespace in text can never match
  let isGap = false;
  for (let place = 0; place !== text.length; place += 1) {
    const char = text.charAt(place);
    const isSpace = /\s/u.test(char);
    if (isSpace && isGap) continue;
    isGap = isSpace;
    const small = char.toLowerCase();
    // a letter whose small form is longer (`İ`) stays: one character is one place
    chars.push(isSpace ? " " : small.length === 1 ? small : char);
    at.push(place);
  }
  // Stryker disable next-line CallExpression: equivalent: namedPlacesOf returns early on empty value, so the sentinel slot is never read
  at.push(text.length);
  return { text: chars.join(""), at };
}

const lastOf = (readings: Iterable<Reading>): Reading | undefined => [...readings].at(-1);

/**
 * The places of a value a model named, as it read it: every place it stands at (`placesOf`), else those where it does but for the size
 * of its letters, its whitespace and its own escapes. None: the text does not hold it.
 */
export function namedPlacesOf(
  text: string,
  readings: readonly Reading[],
  named: string,
): WrittenPlace[] {
  const places = placesOf(text, readings, named);
  const deepest = lastOf(readings);
  if (places.length > 0 || deepest === undefined) return places;
  // Stryker disable next-line OptionalChaining: equivalent: readingsOf always yields at least the depth-0 reading
  const value = folded((lastOf(readingsOf(named))?.text ?? named).trim()).text;
  const read = folded(deepest.text);
  const found: WrittenPlace[] = [];
  if (value === "") return found;
  for (let at = read.text.indexOf(value); at >= 0; at = read.text.indexOf(value, at + 1)) {
    const last = read.at[at + value.length - 1] ?? 0;
    found.push(placeOf(text, deepest, read.at[at] ?? 0, last + 1));
  }
  return found;
}

/** What replaces a value written with escapes, written as deep as the value was. */
export function writtenAs(shown: string, depth: number): string {
  let text = shown;
  for (let level = 0; level < depth; level += 1) text = JSON.stringify(text).slice(1, -1);
  return text;
}

/**
 * Where a text still being said may end inside `value`, in one of its `readings` (`isOpen`): the longest end of a reading the value
 * begins with, or an escape that is not whole; the text's length when there is none.
 */
export function openWrittenAt(text: string, readings: Iterable<Reading>, value: string): number {
  let open = text.length;
  for (const reading of readings) {
    const { length } = reading.text;
    let at = Math.max(0, length - value.length + 1);
    while (!value.startsWith(reading.text.slice(at))) at += 1;
    open = Math.min(open, reading.writtenAt(at));
  }
  return open;
}
