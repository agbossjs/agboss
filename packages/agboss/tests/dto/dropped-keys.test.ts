import { describe, expect, it } from "vitest";
import { List, Nested, Text } from "../../src/dto/index.js";
import { droppedKeysOf, wholeValueOf } from "../../src/dto/dropped-keys.js";
import { ValidationError } from "../../src/index.js";

class PartDto {
  @Text({ prompt: "the part" })
  name!: string;

  @Text({ prompt: "its unit", default: "piece" })
  unit!: string;
}

class OrderDto {
  @Nested(PartDto, { prompt: "the main part" })
  main!: PartDto;

  @List(PartDto, { prompt: "the others", default: [] })
  others!: PartDto[];
}

describe("droppedKeysOf", () => {
  it("finds unknown keys in nested objects and array items with their exact paths", () => {
    const raw = {
      main: { name: "ab", unti: "kg" },
      others: [{ name: "cd", unt: "g" }],
    };
    const parsed = {
      main: { name: "ab", unit: "piece" },
      others: [{ name: "cd", unit: "piece" }],
    };

    expect(droppedKeysOf(raw, parsed)).toEqual([
      ["main", "unti"],
      ["others", 0, "unt"],
    ]);
    expect(droppedKeysOf(raw, parsed, ["order"])).toEqual([
      ["order", "main", "unti"],
      ["order", "others", 0, "unt"],
    ]);
  });

  it("ignores keys given as undefined and leaves present keys with matching values alone", () => {
    const raw = { main: { name: "ab", extra: undefined }, empty: undefined };
    const parsed = { main: { name: "ab", unit: "piece" } };

    expect(droppedKeysOf(raw, parsed)).toEqual([]);
  });

  it("does not descend into null, primitives, or mismatched array/object shapes", () => {
    expect(droppedKeysOf(null, null)).toEqual([]);
    expect(droppedKeysOf({ a: null }, { a: null })).toEqual([]);
    expect(droppedKeysOf({ a: "ab" }, { a: "ab" })).toEqual([]);
    expect(droppedKeysOf({ a: 12 }, { a: 12 })).toEqual([]);
    expect(droppedKeysOf({ a: [1, 2] }, { a: [1, 2] })).toEqual([]);
    expect(droppedKeysOf([1], {})).toEqual([]);
    expect(droppedKeysOf({}, [1])).toEqual([]);
    expect(droppedKeysOf({ extra: 1 }, null)).toEqual([]);
    expect(droppedKeysOf(null, { extra: 1 })).toEqual([]);
    expect(droppedKeysOf({ extra: 1 }, "text")).toEqual([]);
  });

  it("reports top-level unknown keys under their own name", () => {
    expect(droppedKeysOf({ ok: 1, bad: 2 }, { ok: 1 })).toEqual([["bad"]]);
  });
});

describe("wholeValueOf", () => {
  it("returns the validated value when every given key belongs to the DTO", () => {
    expect(wholeValueOf(OrderDto, { main: { name: "ab" } })).toEqual({
      main: { name: "ab", unit: "piece" },
      others: [],
    });
  });

  it("refuses unknown keys at any depth with the DTO name, path and reason", () => {
    const given = { main: { name: "ab", unti: "kg" }, others: [{ name: "cd", unt: "g" }] };
    let caught: unknown;
    try {
      wholeValueOf(OrderDto, given);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ValidationError.DtoInvalid);
    expect(caught).toMatchObject({
      dto: "OrderDto",
      issues: [
        { path: "main.unti", reason: "is no field of it" },
        { path: "others[0].unt", reason: "is no field of it" },
      ],
    });
  });

  it("prefixes reported paths with the caller-supplied path", () => {
    let caught: unknown;
    try {
      wholeValueOf(OrderDto, { main: { name: "ab", unti: "kg" } }, ["payload"]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({
      dto: "OrderDto",
      issues: [{ path: "payload.main.unti", reason: "is no field of it" }],
    });
  });
});
