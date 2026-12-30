/**
 * Review 0.1.4: every format detector, and the search for a value still being said, reads a text in one pass, whatever the text is made
 * of: four times the text takes about four times the time.
 */
import { describe, expect, it } from "vitest";
import { findFormatRanges } from "../../src/pii/detectors/find.js";
import { FORMAT_DETECTORS } from "../../src/pii/detectors/formats.js";
import { openAtOf } from "../../src/pii/detectors/open-values.js";

/** The processor time this process has used, in milliseconds. */
function processorTime(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/**
 * The shortest of a few readings of each text, taken in turns, in processor time: on a busy machine the clock on the wall also counts
 * the turns of other processes, which fall into every reading of the long text and may spare one of the short.
 */
function readingTimes(read: (text: string) => void, ...texts: readonly string[]): number[] {
  const best = texts.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < 5; round += 1)
    texts.forEach((text, index) => {
      const start = processorTime();
      read(text);
      best[index] = Math.min(best[index] ?? 0, processorTime() - start);
    });
  return best;
}

/** Between the four times of a reading in one pass and the sixteen of one that begins again at every character. */
const NEAR_LINEAR = 10;

/** Whether a text four times as long is read in about four times the time; a reading too short to measure is as good as linear. */
function isNearLinear(read: (text: string) => void, shortText: string, longText: string): boolean {
  const [short = 0, long = 0] = readingTimes(read, shortText, longText);
  return long < Math.max(short, 0.5) * NEAR_LINEAR;
}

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

it("the measure tells a pattern that begins again at every character", () => {
  const read = (text: string): void => {
    /a+@/.test(text);
  };
  expect(isNearLinear(read, "a".repeat(5_000), "a".repeat(20_000))).toBe(false);
});

describe.each(FORMAT_DETECTORS.map(({ kind }) => [kind.id, kind] as const))("%s", (_id, kind) => {
  it("a long run of anything is read in one pass", () => {
    const kinds = new Set([kind]);
    const read = (text: string): void => {
      findFormatRanges(text, kinds);
      openAtOf(text, kinds, []);
    };
    for (const unit of UNITS) {
      const run = (size: number): string => `x ${unit.repeat(size / unit.length)} !`;
      const isLinear = isNearLinear(read, run(10_000), run(40_000));
      expect({ unit, isLinear }).toEqual({ unit, isLinear: true });
    }
  });
});
