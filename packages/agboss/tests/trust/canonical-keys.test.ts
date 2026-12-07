/**
 * #1466 (a defect the mutation shard found): two keys that are one text once normalised (`é` as one code
 * point and as `e` + a combining accent) were written to the same slot, the later one winning and the
 * other value left out of the surface — two different objects, one hash.
 */
import { describe, expect, it } from "vitest";
import { canonicalJson, SurfaceError } from "../../src/trust/canonical.js";

const ONE = String.fromCodePoint(0xe9);
const TWO = `e${String.fromCodePoint(0x301)}`;
const keyed = (first: string, one: unknown, second: string, two: unknown): object =>
  Object.fromEntries([
    [first, one],
    [second, two],
  ]);

describe("canonicalJson: keys that normalise to one text", () => {
  it("fails closed, naming the path", () => {
    const both = keyed(ONE, 1, TWO, 2);
    expect(Object.keys(both)).toHaveLength(2);
    expect(() => canonicalJson(both)).toThrow(SurfaceError);
    expect(() => canonicalJson({ a: [both] })).toThrow(/\.a\[0\]\./);
    expect(() => canonicalJson(keyed(`$${ONE}`, 1, `$${TWO}`, 2))).toThrow(SurfaceError);
  });

  it("a key whose value is undefined is left out and collides with nothing", () => {
    expect(canonicalJson(keyed(ONE, undefined, TWO, 2))).toBe(`{"${ONE}":2}`);
    expect(canonicalJson(keyed(ONE, 1, TWO, undefined))).toBe(`{"${ONE}":1}`);
  });

  it("a map's entries are kept apart, as a list", () => {
    const map = new Map([
      [ONE, 1],
      [TWO, 2],
    ]);
    expect(canonicalJson(map)).toBe(`{"$map":[["${ONE}",1],["${ONE}",2]]}`);
  });

  it("a key __proto__ is a key: it changes the text and never vanishes", () => {
    const own = JSON.parse('{"__proto__":1}') as object;
    expect(canonicalJson(own)).toBe('{"__proto__":1}');
    expect(canonicalJson(own)).not.toBe(canonicalJson({}));
    const nested = JSON.parse('{"__proto__":{"a":1}}') as object;
    expect(canonicalJson(nested)).toBe('{"__proto__":{"a":1}}');
    expect(canonicalJson(nested)).not.toBe(canonicalJson({ a: 1 }));
  });
});
