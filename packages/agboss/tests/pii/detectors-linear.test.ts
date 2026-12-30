/**
 * Review 0.1.4: every format detector, and the search for a value still being said, reads a text in one pass, whatever the text is made
 * of: four times the text takes about four times the time.
 */
import { describe, expect, it } from "vitest";
import { findFormatRanges } from "../../src/pii/detectors/find.js";
import { FORMAT_DETECTORS } from "../../src/pii/detectors/formats.js";
import { openAtOf } from "../../src/pii/detectors/open-values.js";
import { NEAR_LINEAR, readingGrowth } from "../helpers/reading-growth.js";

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
      const texts = { short: run(10_000), long: run(40_000) };
      const growth = readingGrowth(read, texts, { rounds: 5, measurable: 0.5 });
      expect(growth, `of ${JSON.stringify(unit)}`).toBeLessThan(NEAR_LINEAR);
    }
  });
});
