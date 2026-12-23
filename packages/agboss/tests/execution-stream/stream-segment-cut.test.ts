/** Review 0.1.4 (PR 1774): where a cut of the text is looked for, and when it is proven. */
import { describe, expect, it } from "vitest";
import { LOOKAHEAD } from "../../src/run/stream/stream-mask-window.js";
import {
  CUT_TRIES,
  cutCandidates,
  isProvenCut,
  provenCutOf,
} from "../../src/run/stream/stream-segment-cut.js";

const upper = (text: string): Promise<string> => Promise.resolve(text.toUpperCase());
const pad = "x".repeat(LOOKAHEAD);

describe("cutCandidates", () => {
  it("are the sentence ends at least the lookahead before the end, latest first", () => {
    const text = `A. B. ${pad}`;

    expect(cutCandidates(text, false, LOOKAHEAD)).toEqual([6, 3]);
    expect(cutCandidates(`A. B. ${pad.slice(1)}`, false, LOOKAHEAD)).toEqual([3]);
    expect(cutCandidates(`A\\nB ${pad}`.replace("\\n", "\n"), false, LOOKAHEAD)).toEqual([2]);
  });

  it("add the whitespaces once the text is long, and never a place inside a run with none", () => {
    const text = `ab cd ${pad}`;

    expect(cutCandidates(text, false, LOOKAHEAD)).toEqual([]);
    expect(cutCandidates(text, true, LOOKAHEAD)).toEqual([6, 3]);
    expect(cutCandidates("x".repeat(500), true, LOOKAHEAD)).toEqual([]);
  });

  it("are at most CUT_TRIES", () => {
    expect(cutCandidates("a ".repeat(500), true, LOOKAHEAD)).toHaveLength(CUT_TRIES);
  });
});

describe("isProvenCut / provenCutOf", () => {
  it("a cut is proven when the halves masked apart read as the whole, not otherwise", async () => {
    const cards = (text: string): Promise<string> =>
      Promise.resolve(text.replaceAll("1111 1111", "<card>"));
    const text = `${pad}1111 1111${pad}`;
    const whole = await cards(text);

    expect(await isProvenCut(text, LOOKAHEAD + 4, cards, whole)).toBe(false);
    expect(await isProvenCut(text, LOOKAHEAD + 9, cards, whole)).toBe(true);
    expect(await isProvenCut(text, LOOKAHEAD, cards, whole)).toBe(true);
  });

  it("a match longer than the lookahead is caught: the whole text is what the halves are read against", async () => {
    const value = "ab ".repeat(100);
    const long = (text: string): Promise<string> => Promise.resolve(text.replaceAll(value, "<v>"));
    const text = `${pad}${value}${pad}`;

    expect(await isProvenCut(text, LOOKAHEAD + 150, long, await long(text))).toBe(false);
    expect(await isProvenCut(text, LOOKAHEAD, long, await long(text))).toBe(true);
  });

  it("the latest proven cut is the answer, an unproven one is skipped, none is undefined", async () => {
    const text = `Dr. Al ${pad} word ${pad}`;
    const named = (part: string): Promise<string> =>
      Promise.resolve(part.replaceAll("Dr. Al", "<n>"));

    expect(await provenCutOf(text, upper, { isLong: true, holdback: LOOKAHEAD })).toBeGreaterThan(
      0,
    );
    expect(
      await provenCutOf("Dr. Al ", upper, { isLong: false, holdback: LOOKAHEAD }),
    ).toBeUndefined();
    expect(await provenCutOf(`Dr. Al${pad}`, named, { isLong: false, holdback: LOOKAHEAD })).toBe(
      undefined,
    );
  });

  it("a mask that fails rejects", async () => {
    const fails = (): Promise<string> => Promise.reject(new Error("x"));

    await expect(
      provenCutOf(`A. ${pad}`, fails, { isLong: false, holdback: LOOKAHEAD }),
    ).rejects.toThrow("x");
  });
});
