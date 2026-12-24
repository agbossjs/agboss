/** Review 0.1.4: the address pattern reads a long run of address characters once, and finds what it found before. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findFormatRanges } from "../../src/pii/detectors/find.js";
import { FORMAT_DETECTORS } from "../../src/pii/detectors/formats.js";
import { PiiKind } from "../../src/pii/kinds.js";

const EMAIL = new Set([PiiKind.Email]);
/** The pattern as it was: it tried every place of a run. */
const EVERY_PLACE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

describe("the address pattern", () => {
  it("tries a run of address characters at its beginning only", () => {
    const { pattern } = FORMAT_DETECTORS.find(({ kind }) => kind === PiiKind.Email) ?? {};
    const inside = new RegExp(pattern?.source ?? "", "y");
    inside.lastIndex = 1;
    expect(inside.test("ann@acme.com")).toBe(false);
    inside.lastIndex = 0;
    expect(inside.test("ann@acme.com")).toBe(true);
  });

  it("finds an address glued to the one before it", () => {
    const text = "a@b.co1x@y.com";
    expect(findFormatRanges(text, EMAIL).map(({ start, end }) => text.slice(start, end))).toEqual([
      "a@b.co",
      "1x@y.com",
    ]);
  });

  it("finds what trying every place finds", () => {
    const text = fc.string({
      unit: fc.constantFrom("a", "b", "co", "com", "1", ".", "@", "-", "_", " ", "é"),
      maxLength: 24,
    });
    fc.assert(
      fc.property(text, (value) => {
        // extensions are cut by `endOf`: none is made of these letters
        const before = [...value.matchAll(EVERY_PLACE)].map((match) => [
          match.index,
          match.index + match[0].length,
        ]);
        expect(findFormatRanges(value, EMAIL).map(({ start, end }) => [start, end])).toEqual(
          before,
        );
      }),
      { numRuns: 5000 },
    );
  });
});
