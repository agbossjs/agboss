/** Review 0.1.4 (PR 1774): where a cut of the text is looked for, and when it is proven. */
import { describe, expect, it } from "vitest";
import { LOOKAHEAD } from "../../src/run/stream/stream-mask-window.js";
import {
  CUT_PLACES,
  cutCandidates,
  NoCut,
  provenCutOf,
  type CutLimits,
} from "../../src/run/stream/stream-segment-cut.js";
import { ShownContext } from "../../src/run/stream/stream-shown-context.js";

const upper = (text: string): Promise<string> => Promise.resolve(text.toUpperCase());
const pad = "x".repeat(LOOKAHEAD);
const limitsOf = (isLong: boolean, openAt = Infinity): CutLimits => ({
  isLong,
  holdback: LOOKAHEAD,
  openAt,
});
const NOTHING = { raw: "", masked: "" };

describe("cutCandidates", () => {
  it("are the sentence ends at least the lookahead before the end, latest first", () => {
    const text = `A. B. ${pad}`;

    expect(cutCandidates(text, limitsOf(false))).toEqual([6, 3]);
    expect(cutCandidates(`A. B. ${pad.slice(1)}`, limitsOf(false))).toEqual([3]);
    expect(cutCandidates(`A\nB ${pad}`, limitsOf(false))).toEqual([2]);
  });

  it("add the whitespaces once the text is long, and with none of them places inside the run", () => {
    const text = `ab cd ${pad}`;

    expect(cutCandidates(text, limitsOf(false))).toEqual([]);
    expect(cutCandidates(text, limitsOf(true))).toEqual([6, 3]);
    expect(cutCandidates("x".repeat(500), limitsOf(false))).toEqual([]);
    expect(cutCandidates("x".repeat(500), limitsOf(true))).toEqual([
      372, 371, 370, 368, 364, 356, 340, 308, 244, 116,
    ]);
  });

  it("are after the signs that end a sentence where no space is written", () => {
    expect(cutCandidates(`日本語。長い、${pad}`, limitsOf(false))).toEqual([7, 4]);
  });

  it("are at most CUT_PLACES", () => {
    expect(cutCandidates("a ".repeat(500), limitsOf(true))).toHaveLength(CUT_PLACES);
  });

  it("are never after the place a value may have begun", () => {
    expect(cutCandidates(`A. B. ${pad}`, limitsOf(false, 6))).toEqual([6, 3]);
    expect(cutCandidates(`A. B. ${pad}`, limitsOf(false, 5))).toEqual([3]);
    expect(cutCandidates(`A. B. ${pad}`, limitsOf(false, 0))).toEqual([]);
  });
});

describe("provenCutOf", () => {
  it("a cut is proven when the halves masked apart read as the whole, and gives the text as the proof masked it", async () => {
    const cards = (text: string): Promise<string> =>
      Promise.resolve(text.replaceAll("1111 1111", "<card>"));

    expect(await provenCutOf(`ab 1111 1111 ${pad}`, cards, limitsOf(true), NOTHING)).toEqual({
      at: 13,
      masked: "ab <card> ",
    });
    // the place between the two groups is the latest one: it is skipped
    expect(
      await provenCutOf(`ab 1111 1111${pad.slice(4)}`, cards, limitsOf(true), NOTHING),
    ).toEqual({ at: 3, masked: "ab " });
  });

  it("a match longer than the lookahead is caught: the whole text is what the halves are read against", async () => {
    const value = "ab ".repeat(100);
    const long = (text: string): Promise<string> => Promise.resolve(text.replaceAll(value, "<v>"));

    expect(await provenCutOf(`${pad}${value}${pad.slice(9)}`, long, limitsOf(true), NOTHING)).toBe(
      NoCut.Unproven,
    );
    expect(await provenCutOf(`${pad}${value}${pad}`, long, limitsOf(true), NOTHING)).toEqual({
      at: LOOKAHEAD + 300,
      masked: `${pad}<v>`,
    });
  });

  it("no place to cut asks the mask nothing", async () => {
    const asked: string[] = [];
    const mask = (text: string): Promise<string> => {
      asked.push(text);
      return Promise.resolve(text);
    };

    expect(await provenCutOf("Dr. Al ", mask, limitsOf(false), NOTHING)).toBe(NoCut.NoPlace);
    expect(asked).toEqual([]);
  });

  it("tries the latest place, then places each about twice as far back: at most eleven asks for one look", async () => {
    const asked: string[] = [];
    // what it says of a text depends on the whole of it: no cut is proven
    const never = (text: string): Promise<string> => {
      asked.push(text);
      return Promise.resolve(`[${String(text.length)}]`);
    };
    const text = `${"ab ".repeat(100)}${pad}`;

    expect(await provenCutOf(text, never, limitsOf(true), NOTHING)).toBe(NoCut.Unproven);

    expect(asked).toHaveLength(11);
    const tried = asked.slice(1).flatMap((part, at) => (at % 2 === 0 ? [part.length] : []));
    expect(tried).toEqual([300, 297, 291, 279, 264]);
  });

  it("the text shown before is read in front and left out of what is given", async () => {
    const shown = { raw: "ab. ", masked: "AB. " };

    expect(await provenCutOf(`cd. ${pad}`, upper, limitsOf(false), shown)).toEqual({
      at: 4,
      masked: "CD. ",
    });
  });

  it("a mask that says something else of the text shown before proves nothing", async () => {
    const asked: string[] = [];
    const mask = (text: string): Promise<string> => {
      asked.push(text);
      return Promise.resolve(text.toUpperCase());
    };
    const shown = { raw: "ab. ", masked: "AX. " };

    expect(await provenCutOf(`cd. ${pad}`, mask, limitsOf(false), shown)).toBe(NoCut.Unproven);
    expect(asked).toHaveLength(1);
  });

  it("a mask that fails rejects", async () => {
    const fails = (): Promise<string> => Promise.reject(new Error("x"));

    await expect(provenCutOf(`A. ${pad}`, fails, limitsOf(false), NOTHING)).rejects.toThrow("x");
  });
});

describe("ShownContext", () => {
  it("keeps whole segments, at least its size of the newest text, and forgets them", () => {
    const context = new ShownContext(4);

    for (const raw of ["ab", "cd", "ef"]) context.add({ raw, masked: raw.toUpperCase() });
    expect(context.text).toEqual({ raw: "cdef", masked: "CDEF" });
    context.add({ raw: "g", masked: "G" });
    expect(context.text).toEqual({ raw: "cdefg", masked: "CDEFG" });
    context.add({ raw: "long one", masked: "LONG ONE" });
    expect(context.text).toEqual({ raw: "long one", masked: "LONG ONE" });
    context.clear();
    expect(context.text).toEqual({ raw: "", masked: "" });
    context.add({ raw: "z", masked: "Z" });
    expect(context.text).toEqual({ raw: "z", masked: "Z" });
  });
});
