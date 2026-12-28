/** #885, decision 35 — a value of a `@Text({ pattern })` from a bounded regex subset; anything else fails closed. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { patternValueOf, UnsupportedPattern } from "../../../src/pii/surrogate/pattern.js";
import { surrogateStreamOf } from "../../../src/pii/surrogate/stream.js";

const streamArb = fc.string({ minLength: 1 }).map((seed) => surrogateStreamOf("salt", seed));

const SUPPORTED: readonly RegExp[] = [
  /^[A-Z]{2}-\d{4}$/,
  /^[a-z0-9-]+$/,
  /^(?:foo|bar|baz)-\d{2,4}$/,
  /^\d{3}-\d{2}-\d{4}$/,
  /^\+?\d{9,12}$/,
  /^[A-Z0-9]{8}(?:-[A-Z0-9]{4}){3}$/,
  /^[^\s@]+@[a-z]+\.[a-z]{2,}$/,
  /^ID\.\d+(?:\.\d+)?$/,
  /^\w{5,10}$/,
  /^[\w.-]{3,20}$/,
  /^(a|b)(c|d)e?$/,
  /^[A-Za-z]+ [A-Za-z]+$/,
  /order-\d+/,
  /^[Ѐ-ӿ]{3}$/,
  /^.{4}$/,
  /^(\d{2}\/){2}\d{4}$/,
  /^x{3}y?$/i,
];

const unsupported = (pattern: RegExp): void => {
  expect(() => patternValueOf(pattern, {}, surrogateStreamOf("s", "t"))).toThrow(
    UnsupportedPattern,
  );
};

describe("#885: a value of a safe pattern", () => {
  it.each(SUPPORTED)("%s: what is made matches it", (pattern) => {
    fc.assert(
      fc.property(streamArb, (stream) => {
        const value = patternValueOf(pattern, {}, stream);
        expect(value).toBeDefined();
        expect(pattern.test(value ?? "")).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("is the same for the same stream", () => {
    const pattern = /^[A-Z]{2}-\d{4}$/;
    const once = patternValueOf(pattern, {}, surrogateStreamOf("s", "t"));
    expect(once).toBe(patternValueOf(pattern, {}, surrogateStreamOf("s", "t")));
  });

  it("keeps to the length limits, longer values for a longer minimum", () => {
    fc.assert(
      fc.property(streamArb, (stream) => {
        const value = patternValueOf(/^[a-z]+$/, { minLength: 12, maxLength: 14 }, stream);
        expect(value).toMatch(/^[a-z]{12,14}$/);
      }),
      { numRuns: 100 },
    );
  });

  it.each([
    [/^[a-z]+$/, 12],
    [/^\d+$/, 8],
    [/^[a-z]{2,}$/, 10],
    [/^(?:ab){3,}$/, 10],
  ])("%s: makes a value of an exact length %i", (pattern, length) => {
    for (let seed = 0; seed < 100; seed += 1) {
      const value = patternValueOf(
        pattern,
        { minLength: length, maxLength: length },
        surrogateStreamOf("salt", String(seed)),
      );
      expect(value).toHaveLength(length);
    }
  });

  it("says nothing when no value fits the limits", () => {
    expect(
      patternValueOf(/^\d{2}$/, { minLength: 5 }, surrogateStreamOf("s", "t")),
    ).toBeUndefined();
  });

  it.each([
    /^(?=.*\d)[a-z0-9]+$/,
    /^(?!admin)[a-z]+$/,
    /(?<=a)b/,
    /^(a)\1$/,
    /^(?<year>\d{4})$/,
    /^\d+?$/,
    /^\bfoo$/,
    /^\p{L}+$/u,
    new RegExp(String.raw`^\u00e9$`),
    /^(a+)+$/,
    /^(\w*\d*)*$/,
    /^([a-z]+\.)+[a-z]+$/,
    /^(?:a|b+)*$/,
    new RegExp(`^${"a".repeat(300)}$`),
    /^(((((((((a)))))))))$/,
    /^((a{999}){999}){999}$/,
    /^(((a{0}){999}){999}){999}$/,
    /^(a{1000}){1000}$/,
    /^[^\w\W]$/,
  ])("%s is unsupported and fails closed", (pattern) => {
    unsupported(pattern);
  });

  it("the reason names the construct, never a value", () => {
    try {
      patternValueOf(/^(?=secret@example\.com)x$/, {}, surrogateStreamOf("s", "t"));
      expect.unreachable("a lookaround is unsupported");
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedPattern);
      expect((error as UnsupportedPattern).reason).not.toContain("secret");
    }
  });
});
