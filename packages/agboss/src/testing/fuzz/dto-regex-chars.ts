/** The character classes of an anchored text pattern, as ranges of code points (#1623). */

/** A range of code points, both ends included. */
export type CharRange = readonly [number, number];

/** The first and the last printable ASCII character: what `.` and a negated class are drawn from. */
const FIRST_PRINTABLE = 0x20;
const LAST_PRINTABLE = 0x7e;

export const PRINTABLE: CharRange = [FIRST_PRINTABLE, LAST_PRINTABLE];
const DIGITS: readonly CharRange[] = [[0x30, 0x39]];
const WORD: readonly CharRange[] = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
];
const SPACE: readonly CharRange[] = [
  [0x09, 0x09],
  [0x20, 0x20],
];

/** The escapes of one control character, by letter (`\\b` a backspace: read in a class only). */
export const SIMPLE_ESCAPES: ReadonlyMap<string, number> = new Map([
  ["n", 0x0a],
  ["t", 0x09],
  ["r", 0x0d],
  ["f", 0x0c],
  ["v", 0x0b],
  ["0", 0x00],
  ["b", 0x08],
]);

const isIn = (code: number, ranges: readonly CharRange[]): boolean =>
  ranges.some(([lo, hi]) => code >= lo && code <= hi);

/** The printable ASCII `ranges` leave out, as ranges. */
export function complementOf(ranges: readonly CharRange[]): readonly CharRange[] {
  const out: [number, number][] = [];
  for (let code = FIRST_PRINTABLE; code <= LAST_PRINTABLE; code += 1) {
    if (isIn(code, ranges)) continue;
    const last = out.at(-1);
    if (last?.[1] === code - 1) last[1] = code;
    else out.push([code, code]);
  }
  return out;
}

export const single = (code: number): CharRange => [code, code];

let classEscapes: ReadonlyMap<string, readonly CharRange[]> | undefined;

/** The class escapes `\d \w \s` and their capitals, by letter: built on first use, so a failure is a test's, not an import's. */
export function classEscapesOf(): ReadonlyMap<string, readonly CharRange[]> {
  classEscapes ??= new Map([
    ["d", DIGITS],
    ["w", WORD],
    ["s", SPACE],
    ["D", complementOf(DIGITS)],
    ["W", complementOf(WORD)],
    ["S", complementOf(SPACE)],
  ]);
  return classEscapes;
}
