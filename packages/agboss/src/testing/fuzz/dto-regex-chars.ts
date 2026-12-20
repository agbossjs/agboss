/** The character classes of an anchored text pattern, as ranges of code points (#1623). */

/** A range of code points, both ends included. */
export type CharRange = readonly [number, number];

export const PRINTABLE: CharRange = [0x20, 0x7e];
const DIGITS: readonly CharRange[] = [[0x30, 0x39]];
const WORD: readonly CharRange[] = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
];
const SPACE: readonly CharRange[] = [
  [0x20, 0x20],
  [0x09, 0x09],
];
export const SIMPLE_ESCAPES: Readonly<Record<string, number>> = {
  n: 0x0a,
  t: 0x09,
  r: 0x0d,
  f: 0x0c,
  v: 0x0b,
  "0": 0x00,
};

/** The printable ASCII `ranges` leave out. */
export function complementOf(ranges: readonly CharRange[]): readonly CharRange[] {
  const out: CharRange[] = [];
  let from = PRINTABLE[0];
  for (const [lo, hi] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (lo > from) out.push([from, Math.min(lo - 1, PRINTABLE[1])]);
    from = Math.max(from, hi + 1);
  }
  if (from <= PRINTABLE[1]) out.push([from, PRINTABLE[1]]);
  return out.filter(([lo, hi]) => lo <= hi);
}

export const single = (code: number): CharRange => [code, code];

/** `\d \w \s` and their capitals, as ranges; `undefined` for another letter. */
export function classEscapeOf(letter: string): readonly CharRange[] | undefined {
  switch (letter) {
    case "d":
      return DIGITS;
    case "w":
      return WORD;
    case "s":
      return SPACE;
    case "D":
      return complementOf(DIGITS);
    case "W":
      return complementOf(WORD);
    case "S":
      return complementOf(SPACE);
    default:
      return undefined;
  }
}
