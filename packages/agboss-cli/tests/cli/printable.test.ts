/** #1613 AC4: what a model or a tool said, made safe for an operator's terminal. */
import { describe, expect, it } from "vitest";
import {
  jsonLines,
  jsonText,
  printable,
  printableDeep,
  printableLine,
  revealingJson,
} from "../../src/cli/printable.js";

describe("printable (#1613 AC4)", () => {
  it("keeps the line feed, the tab and every printable character, any script", () => {
    expect(printable("a\tb\nc Привет 你好 ✓")).toBe("a\tb\nc Привет 你好 ✓");
  });

  it.each([
    ["\u0000", "\\u{0}"],
    ["\u0008", "\\u{8}"],
    ["\u000b", "\\u{b}"],
    ["\r", "\\u{d}"],
    ["\u001b", "\\u{1b}"],
    ["\u001f", "\\u{1f}"],
    ["\u007f", "\\u{7f}"],
    ["\u0080", "\\u{80}"],
    ["\u009b", "\\u{9b}"],
    ["\u009f", "\\u{9f}"],
  ])("writes the control %j as %s, at both ends of every range", (control, shown) => {
    expect(printable(`a${control}b`)).toBe(`a${shown}b`);
  });

  it.each([
    ["\u202e", "\\u{202e}"],
    ["\u202a", "\\u{202a}"],
    ["\u2066", "\\u{2066}"],
    ["\u2069", "\\u{2069}"],
    ["\u200b", "\\u{200b}"],
    ["\u200d", "\\u{200d}"],
    ["\ufeff", "\\u{feff}"],
    ["\u00ad", "\\u{ad}"],
    ["\u2028", "\\u{2028}"],
    ["\u2029", "\\u{2029}"],
  ])(
    "writes the format or separator character %j as %s: bidi overrides, zero-width, BOM, soft hyphen, line and paragraph separators",
    (found, shown) => {
      expect(printable(`a${found}b`)).toBe(`a${shown}b`);
    },
  );

  it("leaves the characters next to the ranges: U+0009, U+000a, U+0020, U+00a0", () => {
    expect(printable("\t\n \u00a0")).toBe("\t\n \u00a0");
  });

  it("makes every string of a value printable, keys too, and leaves the rest as it is", () => {
    const value = { "k\u001b": ["a\u0007", { n: 1, ok: true, none: null }] };

    expect(printableDeep(value)).toEqual({
      "k\\u{1b}": ["a\\u{7}", { n: 1, ok: true, none: null }],
    });
  });

  it("escapes line feeds in printableLine so stored text cannot forge a new line", () => {
    expect(printableLine("a\nb\u001bc")).toBe("a\\u{a}b\\u{1b}c");
  });

  it("escapes unsafe code points and multi-unit characters as lowercase \\uXXXX in jsonText while keeping formatted newlines", () => {
    const formatted = jsonText({ a: "x\u009b\u2028\u{e0001}y" }, 2);

    expect(formatted).toContain("\n  ");
    expect(formatted).toContain('"x\\u009b\\u2028\\udb40\\udc01y"');
    expect(JSON.parse(formatted)).toEqual({ a: "x\u009b\u2028\u{e0001}y" });
  });

  it("gives formatted JSON line by line, a stored line feed inside its line, so an operator's lines still parse", () => {
    const value = { a: "x\ny\u009b", b: [1] };
    const lines = jsonLines(value);

    expect(lines).toEqual(["{", '  "a": "x\\ny\\u009b",', '  "b": [', "    1", "  ]", "}"]);
    expect(JSON.parse(lines.map(printableLine).join("\n"))).toEqual(value);
    expect(jsonLines(undefined)).toEqual(["null"]);
  });

  it("reveals default-ignorable characters and blank braille cells in revealingJson without touching normal text", () => {
    const revealed = revealingJson({ a: "ok\ufe0f\u2800!" });

    expect(revealed).toBe('{"a":"ok\\ufe0f\\u2800!"}');
    expect(JSON.parse(revealed)).toEqual({ a: "ok\ufe0f\u2800!" });
  });
});
