import { describe, expect, it, vi } from "vitest";
import { patternOf, UnsupportedPatternError } from "../../../src/testing/fuzz/dto-regex-parse.js";
import { samplesOfPattern, type LengthBounds } from "../../../src/testing/fuzz/dto-regex.js";
import { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";
import {
  classEscapesOf,
  complementOf,
  PRINTABLE,
} from "../../../src/testing/fuzz/dto-regex-chars.js";

/** #1623 — the pattern reader the value generator writes strings from: every construct, every refusal. */

/** Each source and the tree it reads as. */
const TREES: readonly (readonly [string, string])[] = [
  [
    "\\x41\\u0042",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[65,65]]},{"kind":"chars","ranges":[[66,66]]}]}',
  ],
  [
    "\\r\\f\\v\\0",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[13,13]]},{"kind":"chars","ranges":[[12,12]]},{"kind":"chars","ranges":[[11,11]]},{"kind":"chars","ranges":[[0,0]]}]}',
  ],
  ["[^a]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[32,96],[98,126]]}]}'],
  [
    "[\\s-z]",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[9,9],[32,32],[45,45],[122,122]]}]}',
  ],
  [
    "a{12}",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"chars","ranges":[[97,97]]},"min":12,"max":12}]}',
  ],
  [
    "a{x}b{2}",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97]]},{"kind":"chars","ranges":[[123,123]]},{"kind":"chars","ranges":[[120,120]]},{"kind":"chars","ranges":[[125,125]]},{"kind":"repeat","node":{"kind":"chars","ranges":[[98,98]]},"min":2,"max":2}]}',
  ],
  [
    "\\x4",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[120,120]]},{"kind":"chars","ranges":[[52,52]]}]}',
  ],
  [
    "\\x{2}",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"chars","ranges":[[120,120]]},"min":2,"max":2}]}',
  ],
  [
    "\\u004",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[117,117]]},{"kind":"chars","ranges":[[48,48]]},{"kind":"chars","ranges":[[48,48]]},{"kind":"chars","ranges":[[52,52]]}]}',
  ],
  [
    "\\u{43}",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"chars","ranges":[[117,117]]},"min":43,"max":43}]}',
  ],
  [
    "\\xZ1",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[120,120]]},{"kind":"chars","ranges":[[90,90]]},{"kind":"chars","ranges":[[49,49]]}]}',
  ],
  [
    "\\x1Z",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[120,120]]},{"kind":"chars","ranges":[[49,49]]},{"kind":"chars","ranges":[[90,90]]}]}',
  ],
  [
    "^[a-c]{2,4}$",
    '{"kind":"seq","items":[{"kind":"seq","items":[]},{"kind":"repeat","node":{"kind":"chars","ranges":[[97,99]]},"min":2,"max":4},{"kind":"seq","items":[]}]}',
  ],
  [
    "a|bc",
    '{"kind":"alt","options":[{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97]]}]},{"kind":"seq","items":[{"kind":"chars","ranges":[[98,98]]},{"kind":"chars","ranges":[[99,99]]}]}]}',
  ],
  [
    "(?:ab)+",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97]]},{"kind":"chars","ranges":[[98,98]]}]},"min":1}]}',
  ],
  [
    "(?<n>x)?",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"seq","items":[{"kind":"chars","ranges":[[120,120]]}]},"min":0,"max":1}]}',
  ],
  ["[^ -}]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[126,126]]}]}'],
  [
    "\\d\\w\\s\\D",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[48,57]]},{"kind":"chars","ranges":[[48,57],[65,90],[95,95],[97,122]]},{"kind":"chars","ranges":[[9,9],[32,32]]},{"kind":"chars","ranges":[[32,47],[58,126]]}]}',
  ],
  ["[\\d-z]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[48,57],[45,45],[122,122]]}]}'],
  ["[a\\-z]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97],[45,45],[122,122]]}]}'],
  [
    "\\n\\t",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[10,10]]},{"kind":"chars","ranges":[[9,9]]}]}',
  ],
  ["[\\b]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[8,8]]}]}'],
  [
    "a{2}",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"chars","ranges":[[97,97]]},"min":2,"max":2}]}',
  ],
  [
    "a{2,}",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"chars","ranges":[[97,97]]},"min":2}]}',
  ],
  [
    "a{x}",
    '{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97]]},{"kind":"chars","ranges":[[123,123]]},{"kind":"chars","ranges":[[120,120]]},{"kind":"chars","ranges":[[125,125]]}]}',
  ],
  [
    "a*?",
    '{"kind":"seq","items":[{"kind":"repeat","node":{"kind":"chars","ranges":[[97,97]]},"min":0}]}',
  ],
  [
    "\\bq\\b",
    '{"kind":"seq","items":[{"kind":"seq","items":[]},{"kind":"chars","ranges":[[113,113]]},{"kind":"seq","items":[]}]}',
  ],
  ["\\.", '{"kind":"seq","items":[{"kind":"chars","ranges":[[46,46]]}]}'],
  [".", '{"kind":"seq","items":[{"kind":"chars","ranges":[[32,126]]}]}'],
  [
    "(a)b",
    '{"kind":"seq","items":[{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97]]}]},{"kind":"chars","ranges":[[98,98]]}]}',
  ],
  ["[a-]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[97,97],[45,45]]}]}'],
  ["[\\s]", '{"kind":"seq","items":[{"kind":"chars","ranges":[[9,9],[32,32]]}]}'],
];

/** Each source the reader refuses, and why. */
const REFUSED: readonly (readonly [string, string])[] = [
  ["(?=a)", "its pattern cannot be generated: a look-around"],
  ["(?!a)", "its pattern cannot be generated: a look-around"],
  ["(?<=a)b", "its pattern cannot be generated: a look-around"],
  ["(?<!a)b", "its pattern cannot be generated: a look-around"],
  ["(a)\\1", "its pattern cannot be generated: \\1"],
  ["\\p{L}", "its pattern cannot be generated: \\p"],
  ["\\k<n>", "its pattern cannot be generated: \\k"],
  ["\\cA", "its pattern cannot be generated: \\c"],
  ["\\B", "its pattern cannot be generated: \\B"],
  // a source the engine accepted never ends inside a construct: reading past its end fails closed, never loops
  ["[ab", "its pattern cannot be generated: unexpected end of the pattern"],
  ["[a-", "its pattern cannot be generated: unexpected end of the pattern"],
  ["(", "its pattern cannot be generated: unexpected end of the pattern"],
  ["a\\", "its pattern cannot be generated: unexpected end of the pattern"],
];

describe("patternOf", () => {
  it.each(TREES)("reads %s", (source, tree) => {
    expect(patternOf(source)).toEqual(JSON.parse(tree));
  });

  it("reads \\u{…} as one code point with the u flag", () => {
    expect(patternOf("\\u{43}", true)).toEqual({
      kind: "seq",
      items: [{ kind: "chars", ranges: [[67, 67]] }],
    });
    // braces follow only a \u: \x reads two hex digits, and four after \u without them
    expect(patternOf("\\x{41}", true)).toEqual({
      kind: "seq",
      items: [{ kind: "repeat", node: { kind: "chars", ranges: [[120, 120]] }, min: 41, max: 41 }],
    });
    expect(patternOf("\\u0041", true)).toEqual({
      kind: "seq",
      items: [{ kind: "chars", ranges: [[65, 65]] }],
    });
    expect(new UnsupportedPatternError("a look-around")).toMatchObject({
      name: "UnsupportedPatternError",
      message: "its pattern cannot be generated: a look-around",
    });
  });

  it.each(REFUSED)("refuses %s", (source, message) => {
    expect(() => patternOf(source)).toThrow(UnsupportedPatternError);
    expect(() => patternOf(source)).toThrow(message);
  });
});

describe("the character classes", () => {
  it("complements a set within printable ASCII, joining neighbours into ranges", () => {
    expect(complementOf([])).toEqual([PRINTABLE]);
    expect(complementOf([[0x20, 0x7e]])).toEqual([]);
    expect(complementOf([[0x21, 0x7d]])).toEqual([
      [0x20, 0x20],
      [0x7e, 0x7e],
    ]);
    expect(
      complementOf([
        [0x30, 0x39],
        [0x00, 0x1f],
        [0x7f, 0xff],
      ]),
    ).toEqual([
      [0x20, 0x2f],
      [0x3a, 0x7e],
    ]);
    expect(
      complementOf([
        [0x41, 0x41],
        [0x43, 0x43],
      ]),
    ).toEqual([
      [0x20, 0x40],
      [0x42, 0x42],
      [0x44, 0x7e],
    ]);
  });

  it("builds the class escapes once, on first use", () => {
    expect(classEscapesOf()).toBe(classEscapesOf());
  });

  it("names the class escapes", async () => {
    vi.resetModules();
    const fresh = await import("../../../src/testing/fuzz/dto-regex-chars.js");
    expect(Object.fromEntries(fresh.classEscapesOf())).toEqual({
      d: [[0x30, 0x39]],
      w: [
        [0x30, 0x39],
        [0x41, 0x5a],
        [0x5f, 0x5f],
        [0x61, 0x7a],
      ],
      s: [
        [0x09, 0x09],
        [0x20, 0x20],
      ],
      D: [
        [0x20, 0x2f],
        [0x3a, 0x7e],
      ],
      W: [
        [0x20, 0x2f],
        [0x3a, 0x40],
        [0x5b, 0x5e],
        [0x60, 0x60],
        [0x7b, 0x7e],
      ],
      S: [[0x21, 0x7e]],
    });
  });
});

describe("samplesOfPattern", () => {
  const samples = (pattern: RegExp, bounds: LengthBounds, count: number): readonly string[] =>
    samplesOfPattern(pattern, new FuzzRng(5), bounds, count);

  it("writes each quantifier at its least, its most within the room, then at random", () => {
    expect(samples(/^[a-c]{2,4}$/, {}, 8)).toEqual([
      "bc",
      "caaa",
      "cb",
      "cc",
      "baaa",
      "cacc",
      "ab",
      "caac",
    ]);
    expect(samples(/^(ab|cd)+$/, {}, 4)).toEqual([
      "cd",
      "cdababcdcdcdcdcdab",
      "ab",
      "ababcdcdcdababcdab",
    ]);
  });

  it("keeps the length bounds, the room an open quantifier gets being the longest length", () => {
    expect(samples(/^[a-c]{2,4}$/, { minLength: 3, maxLength: 3 }, 8)).toEqual([
      "baa",
      "acc",
      "bba",
      "abb",
      "acb",
      "aca",
      "ccb",
    ]);
    expect(samples(/^x*$/, { maxLength: 2 }, 8)).toEqual(["", "xx", "x"]);
    expect(samples(/^a{5}$/, { maxLength: 3 }, 8)).toEqual([]);
  });

  it("reads a pattern with the u or the v flag as unicode", () => {
    expect(samples(/^\u{1F600}$/u, {}, 2)).toEqual(["\u{1F600}"]);
    expect(samples(new RegExp("^\\u{41}$", "v"), {}, 2)).toEqual(["A"]);
    expect(samples(new RegExp("^\\u{2}$"), {}, 2)).toEqual(["uu"]);
  });

  it("stops at the count, and tests each string afresh whatever the pattern's flags", () => {
    expect(samples(/^\d{3}$/gi, {}, 3)).toEqual(["399", "201", "957"]);
    expect(samples(/^q$/, {}, 5)).toEqual(["q"]);
  });
});
