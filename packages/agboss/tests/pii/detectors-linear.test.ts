/**
 * Review 0.1.4: every format detector, and the search for a value still being said, reads a text in one pass, whatever the text is made
 * of: four times the text takes about four times the time.
 */
import { describe, expect, it } from "vitest";
import { findFormatRanges } from "../../src/pii/detectors/find.js";
import { FORMAT_DETECTORS } from "../../src/pii/detectors/formats.js";
import { openAtOf } from "../../src/pii/detectors/open-values.js";

/** The shortest of a few readings of each text, taken in turns: what else the machine does lengthens one, not all. */
function readingTimes(read: (text: string) => void, ...texts: readonly string[]): number[] {
  const best = texts.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < 5; round += 1)
    texts.forEach((text, index) => {
      const start = performance.now();
      read(text);
      best[index] = Math.min(best[index] ?? 0, performance.now() - start);
    });
  return best;
}

/** Between the four times of a reading in one pass and the sixteen of one that begins again at every character. */
const NEAR_LINEAR = 10;

/** What the patterns repeat, and the letters their values begin with. */
const UNITS = [
  "\\",
  "\\n",
  "\\u000a",
  " ",
  "\n",
  "_",
  "-",
  ".",
  "@",
  "+",
  "a",
  "aB3",
  "7",
  "7 ",
  "12.3456,",
  "1.",
  "a.",
  "a@",
  "a@b.",
  "00:",
  "0a:",
  "eyJ",
  "eyJa.",
  "sk-",
  "password",
  "password ",
  "password: ",
  "password=",
  '"',
  '\\"',
  '"password"',
  '"password":',
  '"password":"',
  '\\"password\\":\\"',
  '"password":\\\\"',
  '"password"\\n',
  "\\u0022",
  "(1) ",
  "+1 ",
  "GB82 ",
  "AB 12 ",
];

describe.each(FORMAT_DETECTORS.map(({ kind }) => [kind.id, kind] as const))("%s", (_id, kind) => {
  it("a long run of anything is read in one pass", () => {
    const kinds = new Set([kind]);
    const read = (text: string): void => {
      findFormatRanges(text, kinds);
      openAtOf(text, kinds, []);
    };
    for (const unit of UNITS) {
      const run = (size: number): string => `x ${unit.repeat(size / unit.length)} !`;
      const [short = 0, long = 0] = readingTimes(read, run(10_000), run(40_000));
      // a reading too short to measure is as good as linear
      const bound = Math.max(short, 0.5) * NEAR_LINEAR;
      expect({ unit, long: long < bound }).toEqual({ unit, long: true });
    }
  });
});
