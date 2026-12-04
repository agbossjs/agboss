/**
 * #1461 — a configuration value as the plain data a manifest hashes: what each kind of value becomes, in which order,
 * and that a credential is never read.
 */
import { describe, expect, it } from "vitest";
import { plainDataOf } from "../../src/manifest/plain-data.js";
import { sha256Hex } from "../../src/trust/canonical.js";

describe("plainDataOf: values", () => {
  it("keeps primitives, and reads null and undefined as null at the top", () => {
    expect(plainDataOf(1)).toBe(1);
    expect(plainDataOf("text")).toBe("text");
    expect(plainDataOf(false)).toBe(false);
    expect(plainDataOf(null)).toBeNull();
    expect(plainDataOf(undefined)).toBeNull();
  });

  it("names a bigint, a symbol with its description or none, and a function by the digest of its source", () => {
    expect(plainDataOf(12n)).toStrictEqual({ $bigint: "12" });
    expect(plainDataOf(Symbol("tag"))).toStrictEqual({ $symbol: "tag" });
    expect(plainDataOf(Symbol())).toStrictEqual({ $symbol: "" });
    const fn = (left: number): number => left + 1;
    expect(plainDataOf(fn)).toStrictEqual({ $fn: sha256Hex(String(fn)) });
  });

  it("writes a date as its ISO text", () => {
    expect(plainDataOf(new Date("2026-01-02T03:04:05.000Z"))).toStrictEqual({
      $date: "2026-01-02T03:04:05.000Z",
    });
  });

  it("reads an array member by member, a hole or undefined as null", () => {
    expect(plainDataOf([1, undefined, [2, "x"], { a: 1 }])).toStrictEqual([
      1,
      null,
      [2, "x"],
      { a: 1 },
    ]);
    expect(plainDataOf([])).toStrictEqual([]);
  });
});

describe("plainDataOf: objects", () => {
  it("lists the fields in key order, leaves out the ones that are undefined and keeps null", () => {
    const result = plainDataOf({ z: 1, a: { y: 2, b: 3 }, gone: undefined, none: null });
    expect(result).toStrictEqual({ a: { b: 3, y: 2 }, none: null, z: 1 });
    expect(Object.keys(result as object)).toEqual(["a", "none", "z"]);
    expect(Object.keys((result as { a: object }).a)).toEqual(["b", "y"]);
  });

  it("names the constructor of a class instance, and none for a plain object or one with no prototype", () => {
    class Retry {
      attempts = 3;
    }
    expect(plainDataOf(new Retry())).toStrictEqual({ $type: "Retry", attempts: 3 });
    expect(plainDataOf({ attempts: 3 })).toStrictEqual({ attempts: 3 });
    expect(
      plainDataOf(Object.assign(Object.create(null) as object, { attempts: 3 })),
    ).toStrictEqual({ attempts: 3 });
  });

  it("names an empty constructor for an instance whose prototype chain holds no constructor", () => {
    const bare = Object.create(Object.create(null) as object) as Record<string, unknown>;
    bare.kept = true;
    expect(plainDataOf(bare)).toStrictEqual({ $type: "", kept: true });
  });

  it("reads a field whose key names a credential as set, never its value, and an unset one as nothing", () => {
    const credentials = {
      apiKey: "k1",
      apikey: "k2",
      "api-key": "k3",
      api_key: "k4",
      password: "p",
      passphrase: "pp",
      Authorization: "Bearer x",
      bearer: "b",
      token: "t",
      accessToken: "a1",
      "access-token": "a2",
      access_token: "a3",
      accesstoken: "a4",
      clientSecret: "s",
      PASSWORD2: "upper",
    };
    const result = plainDataOf({ ...credentials, secretLess: undefined, apiKeyless: undefined });
    for (const key of Object.keys(credentials))
      expect((result as Record<string, unknown>)[key], key).toStrictEqual({ $set: true });
    expect(Object.keys(result as object)).toHaveLength(Object.keys(credentials).length);
    expect(plainDataOf({ token: null })).toStrictEqual({ token: { $set: true } });
  });

  it("keeps a field whose key only looks like a token or a key", () => {
    expect(
      plainDataOf({ mytoken: 1, tokens: 2, token2: 3, apis: 4, api: 5, keyapi: 6, accesses: 7 }),
    ).toStrictEqual({ mytoken: 1, tokens: 2, token2: 3, apis: 4, api: 5, keyapi: 6, accesses: 7 });
  });

  it("marks a cycle where it closes, and reads a shared member in full each time", () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    loop.list = [loop];
    expect(plainDataOf(loop)).toStrictEqual({
      list: [{ $cycle: true }],
      name: "loop",
      self: { $cycle: true },
    });
    const shared = { n: 1 };
    expect(plainDataOf({ first: shared, second: shared, both: [shared, shared] })).toStrictEqual({
      both: [{ n: 1 }, { n: 1 }],
      first: { n: 1 },
      second: { n: 1 },
    });
  });
});

describe("plainDataOf: sets and maps", () => {
  it("lists a set's members sorted by their text, whatever order they were added in", () => {
    expect(plainDataOf(new Set(["c", "a", "b"]))).toStrictEqual({ $set: ["a", "b", "c"] });
    expect(plainDataOf(new Set(["b", "c", "a"]))).toStrictEqual({ $set: ["a", "b", "c"] });
    expect(plainDataOf(new Set(["a", "b", "c"]))).toStrictEqual({ $set: ["a", "b", "c"] });
    expect(plainDataOf(new Set())).toStrictEqual({ $set: [] });
  });

  it("reads a set's members as plain data, an undefined one as null", () => {
    expect(plainDataOf(new Set([undefined, 1, 10n, { b: 2, a: 1 }]))).toStrictEqual({
      $set: [1, null, { $bigint: "10" }, { a: 1, b: 2 }],
    });
  });

  it("lists a map's entries sorted, key and value each as plain data", () => {
    expect(
      plainDataOf(
        new Map<unknown, unknown>([
          ["b", { z: 1, y: undefined }],
          ["c", undefined],
          ["a", [1]],
        ]),
      ),
    ).toStrictEqual({
      $map: [
        ["a", [1]],
        ["b", { z: 1 }],
        ["c", null],
      ],
    });
    expect(
      plainDataOf(
        new Map<unknown, unknown>([
          [undefined, 1],
          [2, 3],
        ]),
      ),
    ).toStrictEqual({
      $map: [
        [2, 3],
        [null, 1],
      ],
    });
    expect(plainDataOf(new Map())).toStrictEqual({ $map: [] });
  });

  it("is the same data for the same members in any insertion order", () => {
    const one = new Map([
      ["x", 1],
      ["y", 2],
    ]);
    const other = new Map([
      ["y", 2],
      ["x", 1],
    ]);
    expect(plainDataOf(one)).toStrictEqual(plainDataOf(other));
    expect(plainDataOf({ s: new Set([2, 1]) })).toStrictEqual(plainDataOf({ s: new Set([1, 2]) }));
  });
});
