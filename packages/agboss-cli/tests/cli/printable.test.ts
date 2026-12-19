/** #1613 AC4: what a model or a tool said, made safe for an operator's terminal. */
import { describe, expect, it } from "vitest";
import { printable, printableDeep } from "../../src/cli/printable.js";

describe("printable (#1613 AC4)", () => {
  it("keeps the line feed, the tab and every printable character, any script", () => {
    expect(printable("a\tb\nc Привет 你好 ✓")).toBe("a\tb\nc Привет 你好 ✓");
  });

  it.each([
    ["\u0000", "\\x00"],
    ["\u0008", "\\x08"],
    ["\u000b", "\\x0b"],
    ["\r", "\\x0d"],
    ["\u001b", "\\x1b"],
    ["\u001f", "\\x1f"],
    ["\u007f", "\\x7f"],
    ["\u0080", "\\x80"],
    ["\u009b", "\\x9b"],
    ["\u009f", "\\x9f"],
  ])("writes the control %j as %s, at both ends of every range", (control, shown) => {
    expect(printable(`a${control}b`)).toBe(`a${shown}b`);
  });

  it("leaves the characters next to the ranges: U+0009, U+000a, U+0020, U+00a0", () => {
    expect(printable("\t\n \u00a0")).toBe("\t\n \u00a0");
  });

  it("makes every string of a value printable, keys too, and leaves the rest as it is", () => {
    const value = { "k\u001b": ["a\u0007", { n: 1, ok: true, none: null }] };

    expect(printableDeep(value)).toEqual({ "k\\x1b": ["a\\x07", { n: 1, ok: true, none: null }] });
  });
});
