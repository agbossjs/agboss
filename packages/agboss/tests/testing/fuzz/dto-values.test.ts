import { describe, expect, it } from "vitest";
import type { FieldSettings, FieldSpec, ScalarKind } from "../../../src/dto/types.js";
import { fieldCandidates } from "../../../src/testing/fuzz/dto-fields.js";
import { valuesOfScalar } from "../../../src/testing/fuzz/dto-scalars.js";
import {
  DEFAULT_FUZZ_SEED,
  FUZZ_SEED_ENV_VARIABLE,
  FuzzRng,
  fuzzSeedOf,
  keyOf,
} from "../../../src/testing/fuzz/fuzz-rng.js";

/**
 * #1623 — the values the generator is made of, exactly: the seeded source, every scalar kind with its
 * limits, a field's candidates. A change of any value or of its order is a change a test sees.
 */

const draws = (rng: FuzzRng, count: number): number[] =>
  Array.from({ length: count }, () => rng.next());

describe("FuzzRng", () => {
  it("draws the same numbers for the same seed, stream and lineage", () => {
    expect(draws(new FuzzRng(42), 3)).toEqual([
      0.3253789774607867, 0.043896236922591925, 0.5385119924321771,
    ]);
    expect(draws(new FuzzRng(2 ** 40 + 3), 2)).toEqual([0.7125365312676877, 0.4692208187188953]);
    expect(draws(new FuzzRng(42, 5), 2)).toEqual([0.3851583974901587, 0.7942931123543531]);
    expect(draws(new FuzzRng(42).fork("a"), 2)).toEqual([0.27017075289040804, 0.23015663400292397]);
    expect(draws(new FuzzRng(42).fork("a").fork("b"), 2)).toEqual([
      0.2407271103002131, 0.6375291044823825,
    ]);
    expect(draws(new FuzzRng(42).fork("b"), 2)).toEqual([0.024202622938901186, 0.8371491355355829]);
    // a fork does not depend on what its parent drew
    const parent = new FuzzRng(42);
    parent.next();
    expect(draws(parent.fork("a"), 2)).toEqual(draws(new FuzzRng(42).fork("a"), 2));
  });

  it("draws whole numbers within both bounds, and picks any item, undefined too", () => {
    const ints = new FuzzRng(9);
    expect(Array.from({ length: 10 }, () => ints.int(-2, 2))).toEqual([
      1, -2, 2, -1, -1, -1, -2, 0, -1, -2,
    ]);
    expect(new FuzzRng(1).int(3, 3)).toBe(3);
    const picks = new FuzzRng(9);
    expect(Array.from({ length: 6 }, () => picks.pick(["x", undefined, "z"]))).toEqual([
      undefined,
      "x",
      "z",
      "x",
      "x",
      "x",
    ]);
  });

  it("refuses an empty pick and inverted bounds by name", () => {
    expect(() => new FuzzRng(1).pick([])).toThrow(new RangeError("pick([]): nothing to pick"));
    expect(() => new FuzzRng(1).int(2, 1)).toThrow(new RangeError("int(2, 1): max is below min"));
  });

  it("keys a value as its JSON, an absent one as undefined", () => {
    expect(keyOf(undefined)).toBe("undefined");
    expect(keyOf({ a: [1, "b"] })).toBe('{"a":[1,"b"]}');
  });
});

describe("fuzzSeedOf", () => {
  it("takes the seed given, else a whole AGBOSS_FUZZ_SEED, else the default", () => {
    expect(fuzzSeedOf(0, { [FUZZ_SEED_ENV_VARIABLE]: "9" })).toBe(0);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: "9" })).toBe(9);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: " 0 " })).toBe(0);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: " " })).toBe(DEFAULT_FUZZ_SEED);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: "-1" })).toBe(DEFAULT_FUZZ_SEED);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: "1.5" })).toBe(DEFAULT_FUZZ_SEED);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: "1e300" })).toBe(DEFAULT_FUZZ_SEED);
    expect(fuzzSeedOf(undefined, {})).toBe(DEFAULT_FUZZ_SEED);
    expect(DEFAULT_FUZZ_SEED).toBe(0xa6b055);
    expect(FUZZ_SEED_ENV_VARIABLE).toBe("AGBOSS_FUZZ_SEED");
  });

  it("refuses a given seed that is none, by name", () => {
    expect(() => fuzzSeedOf(-1, {})).toThrow(
      new RangeError("seed: -1 — a whole number from 0 (a safe integer)"),
    );
    expect(() => fuzzSeedOf(1.5, {})).toThrow(RangeError);
    expect(() => fuzzSeedOf(2 ** 53, {})).toThrow(RangeError);
  });
});

const values = (kind: ScalarKind, settings: FieldSettings = {}): unknown[] =>
  valuesOfScalar(kind, settings, new FuzzRng(7));

describe("valuesOfScalar", () => {
  it("gives a typical value first, then the kind's edges, each its schema accepts", () => {
    expect(values("integer")).toEqual([58, -1000, 1000, 0, 1, -1, -999, 999, 0]);
    expect(values("decimal")).toEqual([58.001, -1000, 1000, 0, 1, -1, -999, 999, 0]);
    expect(values("flag")).toEqual([true, false]);
    expect(values("email")).toEqual([
      "nilkapjb@example.com",
      "a@b.co",
      "quqexase+tag@sub.example.org",
    ]);
    expect(values("url")).toEqual([
      "https://example.com/nilkapjb",
      "http://localhost:3000",
      "https://quqexase.example.org/a/b?c=d#e",
    ]);
    expect(values("uuid")).toEqual([
      "85660951-aca2-4e0b-a334-130081e01d7a",
      "00000000-0000-0000-0000-000000000000",
    ]);
    expect(values("date")).toEqual(["2038-05-13", "2024-02-29", "1970-01-01", "9999-12-31"]);
    expect(values("date-time")).toEqual([
      "2038-05-13T09:00:00Z",
      "2026-01-01T00:00:00Z",
      "2026-12-31T23:59:59.999Z",
      "2038-05-13T12:30:00+05:30",
      "2038-05-13T12:00:00-12:00",
    ]);
    expect(values("duration")).toEqual([
      "PT1H30M",
      "PT0S",
      "P1D",
      "P1W",
      "P1Y2M3DT4H5M6S",
      "PT0.5S",
    ]);
    expect(values("decimal-string")).toEqual([
      "52900.34",
      "0",
      "-0",
      "-1",
      "52900.40",
      "0.53",
      "999999999999999999",
    ]);
    expect(values("currency-code")).toEqual(["MUR", "AED", "ZWG"]);
    expect(values("country-code")).toEqual(["LS", "AD", "ZW"]);
    expect(values("phone-number")).toEqual(["+4440530676", "+28", "+171220200519008"]);
    expect(values("media-type")).toEqual([
      "application/json",
      "text/plain",
      "image/svg+xml",
      "application/vnd.api+json",
      "a/b",
    ]);
    expect(values("time-zone")).toEqual(["Asia/Beirut", "Africa/Abidjan", "UTC"]);
  });

  it("meets a number's limits, never a negative zero", () => {
    expect(values("integer", { min: -5, max: 5 })).toEqual([0, -5, 5, 0, 1, -1, -4, 4, 0]);
    const nearZero = values("integer", { min: -1, max: 0 });
    expect(nearZero).toEqual([0, -1, 0, 0, -1, 0, -1, 0]);
    expect(nearZero.some((value) => Object.is(value, -0))).toBe(false);
    expect(values("integer", { min: 3, max: 3 })).toEqual([3, 3, 3, 3]);
    expect(values("decimal", { min: 0, max: 1 })).toEqual([0.529, 0, 1, 0, 1, 1, 0, 0.5]);
  });

  it("writes a decimal text at its scale", () => {
    expect(values("decimal-string", { scale: 1 })).toEqual([
      "52900.3",
      "0",
      "-0",
      "-1",
      "52900.4",
      "0.4",
      "999999999999999999",
    ]);
    expect(values("decimal-string", { scale: 3 })).toEqual([
      "52900.34",
      "0",
      "-0",
      "-1",
      "52900.405",
      "0.306",
      "999999999999999999",
    ]);
  });

  it("writes a text at a typical length, its least, its greatest and next to them", () => {
    const text = values("text") as string[];
    expect(text.map((one) => one.length)).toEqual([12, 0, 256, 1, 255]);
    expect(text[0]).toBe("tmpoavncx2xg");
    expect(text.every((one) => /^[a-z0-9 ]*$/.test(one))).toBe(true);
    expect(values("text", { minLength: 2, maxLength: 5 })).toEqual(["tmpoa", "vn", "cx2", "xg7a"]);
    expect(values("text", { minLength: 3, maxLength: 3 })).toEqual(["tmp"]);
    expect(values("text", { maxLength: 0 })).toEqual([""]);
    expect((values("text", { minLength: 300 }) as string[]).map((one) => one.length)).toEqual([
      300,
    ]);
  });

  it("writes a key of its safe characters, 1 to 200 of them", () => {
    const key = values("key-text") as string[];
    expect(key.map((one) => one.length)).toEqual([12, 1, 200, 2, 199]);
    expect(key[0]).toBe("IwCAaMyePZPm");
    expect(key.every((one) => /^[a-zA-Z0-9._:-]+$/.test(one))).toBe(true);
    expect((values("key-text", { maxLength: 300 }) as string[]).map((one) => one.length)).toEqual([
      12, 1, 200, 2, 199,
    ]);
    expect(values("key-text", { minLength: 3, maxLength: 4 })).toEqual(["IwCA", "aMy"]);
    expect(values("key-text", { maxLength: 1 })).toEqual(["I"]);
  });

  it("writes a pattern's strings", () => {
    expect(values("text", { pattern: /^[A-Z]{2}-\d{2,3}$/ })).toEqual([
      "IK-07",
      "EA-220",
      "XB-885",
      "HJ-40",
      "LT-863",
      "IT-183",
      "KM-11",
      "VI-772",
    ]);
  });
});

/** A DTO the nested field holds: the generator itself is stubbed. */
class NestedDto {
  readonly nested = true;
}

/** A field spec as a decorator records it. */
const field = (spec: Partial<FieldSpec> & Pick<FieldSpec, "kind">): FieldSpec => ({
  name: "f",
  optional: false,
  settings: {},
  isPrivate: false,
  ...spec,
});

const noNested = (): readonly unknown[] => ["nested"];

describe("fieldCandidates", () => {
  const of = (spec: Partial<FieldSpec> & Pick<FieldSpec, "kind">) =>
    fieldCandidates(field(spec), new FuzzRng(7), noNested);

  it("splits the values into the typical one and the boundaries, each once", () => {
    expect(of({ kind: "flag" })).toEqual({ nominal: [true], boundary: [false] });
    expect(of({ kind: "integer", settings: { min: 3, max: 3 } })).toEqual({
      nominal: [3],
      boundary: [],
    });
    expect(of({ kind: "one-of", settings: { values: ["a", "b", "c"] } })).toEqual({
      nominal: ["a"],
      boundary: ["b", "c"],
    });
  });

  it("puts the example first and an optional field's absence last, never twice", () => {
    expect(of({ kind: "flag", settings: { example: false } })).toEqual({
      nominal: [false, true],
      boundary: [],
    });
    expect(of({ kind: "flag", optional: true })).toEqual({
      nominal: [true],
      boundary: [false, undefined],
    });
  });

  it("makes a nested field of the generator's own values, a list at its sizes", () => {
    const nested = { kind: "dto", dto: NestedDto } as const;
    expect(of({ kind: "nested", element: nested })).toEqual({ nominal: ["nested"], boundary: [] });
    const enumList = { kind: "enum", values: ["x", "y"] } as const;
    expect(
      of({ kind: "list-of", element: enumList, settings: { minItems: 0, maxItems: 3 } }),
    ).toEqual({ nominal: [["x"]], boundary: [[], ["y", "x", "y"]] });
    expect(of({ kind: "list-of", element: enumList, settings: { minItems: 2 } })).toEqual({
      nominal: [["x", "y"]],
      boundary: [["y", "x", "y", "x"]],
    });
    expect(of({ kind: "list-of", element: enumList, settings: { maxItems: 0 } })).toEqual({
      nominal: [[]],
      boundary: [],
    });
    const scalarList = { kind: "scalar", scalar: "flag" } as const;
    expect(of({ kind: "list-of", element: scalarList })).toEqual({
      nominal: [[true]],
      boundary: [[], [false, true]],
    });
    expect(of({ kind: "nested", element: scalarList })).toEqual({
      nominal: [true],
      boundary: [false],
    });
  });

  it("refuses a required field with no value at all", () => {
    expect(() => of({ kind: "text", settings: { pattern: /^a{5}$/, maxLength: 3 } })).toThrow(
      new RangeError("no text value keeps its constraints"),
    );
    expect(
      of({ kind: "text", optional: true, settings: { pattern: /^a{5}$/, maxLength: 3 } }),
    ).toEqual({ nominal: [], boundary: [undefined] });
  });
});

describe("valuesOfScalar's pattern bounds", () => {
  it("writes an open repeat out to the field's maxLength", () => {
    expect(values("text", { pattern: /^a+$/, maxLength: 30 })).toEqual(
      [1, 13, 12, 7, 5, 4, 29, 2].map((length) => "a".repeat(length)),
    );
  });

  it("keeps a pattern's strings within the field's lengths", () => {
    const short = values("text", { pattern: /^a{1,5}$/, maxLength: 2 }) as string[];
    expect(short.length).toBeGreaterThan(0);
    expect(short.every((one) => one.length <= 2)).toBe(true);
    const long = values("text", { pattern: /^a{1,5}$/, minLength: 4 }) as string[];
    expect(long.length).toBeGreaterThan(0);
    expect(long.every((one) => one.length >= 4)).toBe(true);
  });
});
