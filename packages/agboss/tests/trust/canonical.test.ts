/** #1466: the canonical form, pinned byte for byte — what is one text, what is two, and what fails closed. */
import { runInNewContext } from "node:vm";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import {
  canonicalDigest,
  canonicalJson,
  functionSourceDigest,
  sha256Hex,
  SurfaceError,
  withoutKey,
} from "../../src/trust/canonical.js";

/** A function whose text is exactly `source`, built outside the test file's own transform. */
const fromSource = (source: string): (() => unknown) =>
  runInNewContext(`(${source})`) as () => unknown;

const errorOf = (run: () => unknown): SurfaceError => {
  try {
    run();
  } catch (error) {
    if (error instanceof SurfaceError) return error;
    throw error;
  }
  throw new Error("expected a SurfaceError");
};

describe("canonicalJson: the text of each kind of value", () => {
  it("scalars", () => {
    expect(canonicalJson("a")).toBe('"a"');
    expect(canonicalJson(1.5)).toBe("1.5");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(false)).toBe("false");
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson(0)).toBe("0");
    expect(canonicalJson(12n)).toBe('{"$bigint":"12"}');
    expect(canonicalJson(-12n)).toBe('{"$bigint":"-12"}');
  });

  it("a text: NFC and one line ending, in values and in keys", () => {
    expect(canonicalJson("é")).toBe(canonicalJson("é"));
    expect(canonicalJson("a\r\nb\rc\nd")).toBe('"a\\nb\\nc\\nd"');
    expect(canonicalJson({ é: 1 })).toBe(canonicalJson({ é: 1 }));
    expect(canonicalJson("a\n\nb")).toBe('"a\\n\\nb"');
    expect(canonicalJson("\r\r")).toBe('"\\n\\n"');
  });

  it("an array keeps its order and turns an undefined into null", () => {
    expect(canonicalJson([3, undefined, "a", [1, undefined]])).toBe('[3,null,"a",[1,null]]');
    expect(canonicalJson([])).toBe("[]");
  });

  it("an object has sorted keys and drops what is undefined", () => {
    expect(canonicalJson({ b: 1, a: undefined, c: { z: 1, y: 2 } })).toBe(
      '{"b":1,"c":{"y":2,"z":1}}',
    );
    expect(canonicalJson({})).toBe("{}");
    expect(canonicalJson({ a: undefined })).toBe("{}");
    expect(canonicalJson(Object.assign(Object.create(null) as object, { b: 1, a: 2 }))).toBe(
      '{"a":2,"b":1}',
    );
  });

  it("keys sort by their code units, one way on every platform", () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3, "": 4, ab: 5, a1: 6, é: 7 })).toBe(
      '{"":4,"B":2,"a":3,"a1":6,"ab":5,"b":1,"é":7}',
    );
  });

  it("integer-like keys come first, in numeric order: the order of a JS object, the same on every platform", () => {
    expect(canonicalJson({ b: 1, "10": 2, "9": 3 })).toBe('{"9":3,"10":2,"b":1}');
  });

  it("a key that starts with `$` is escaped and never reads as a tagged encoding", () => {
    expect(canonicalJson({ $date: "x" })).toBe('{"$$date":"x"}');
    expect(canonicalJson({ $date: "x" })).not.toBe(canonicalJson(new Date(0)));
    expect(canonicalJson({ $set: [1] })).not.toBe(canonicalJson(new Set([1])));
    expect(canonicalJson({ a$: 1 })).toBe('{"a$":1}');
    expect(canonicalJson({ $: 1 })).toBe('{"$$":1}');
  });

  it("a date, bytes", () => {
    expect(canonicalJson(new Date("2026-01-02T03:04:05.678Z"))).toBe(
      '{"$date":"2026-01-02T03:04:05.678Z"}',
    );
    expect(canonicalJson(new Uint8Array([0, 15, 255]))).toBe('{"$bytes":"000fff"}');
    expect(canonicalJson(Buffer.from([1, 2]))).toBe('{"$bytes":"0102"}');
    expect(canonicalJson(new Uint8Array([]))).toBe('{"$bytes":""}');
  });

  it("a set by its sorted members, a map by its sorted entries; neither is an array or an object", () => {
    expect(canonicalJson(new Set(["b", "a"]))).toBe('{"$set":["a","b"]}');
    expect(canonicalJson(new Set([{ b: 1 }, { a: 1 }]))).toBe('{"$set":[{"a":1},{"b":1}]}');
    expect(canonicalJson(new Set())).toBe('{"$set":[]}');
    expect(
      canonicalJson(
        new Map<unknown, unknown>([
          ["b", 1],
          ["a", { z: undefined, y: 2 }],
        ]),
      ),
    ).toBe('{"$map":[["a",{"y":2}],["b",1]]}');
    expect(canonicalJson(new Map())).toBe('{"$map":[]}');
    expect(canonicalJson(new Set([1]))).not.toBe(canonicalJson([1]));
    expect(canonicalJson(new Map([["a", 1]]))).not.toBe(canonicalJson({ a: 1 }));
  });

  it("a set member and a map entry that are undefined are null, a map key too", () => {
    expect(canonicalJson(new Set([undefined]))).toBe('{"$set":[null]}');
    expect(canonicalJson(new Map([["a", undefined]]))).toBe('{"$map":[["a",null]]}');
    expect(canonicalJson(new Map([[undefined, 1]]))).toBe('{"$map":[[null,1]]}');
  });

  it("the sort of a set and a map is by text: 10 before 9, not by value", () => {
    expect(canonicalJson(new Set([9, 10, 1]))).toBe('{"$set":[1,10,9]}');
    expect(
      canonicalJson(
        new Map([
          [9, "a"],
          [10, "b"],
        ]),
      ),
    ).toBe('{"$map":[[10,"b"],[9,"a"]]}');
    expect(canonicalJson(new Set(["b", "a", "c", "a2"]))).toBe('{"$set":["a","a2","b","c"]}');
  });

  it("a set holding equal texts in other forms: members are normalised before they are sorted", () => {
    expect(canonicalJson(new Set(["é", "z"]))).toBe(canonicalJson(new Set(["z", "é"])));
  });

  it("the same object twice is no cycle", () => {
    const shared = { a: 1 };
    expect(canonicalJson({ x: shared, y: shared, z: [shared, shared] })).toBe(
      '{"x":{"a":1},"y":{"a":1},"z":[{"a":1},{"a":1}]}',
    );
    const member = { m: 1 };
    expect(canonicalJson(new Set([member, { n: 1 }]))).toBe('{"$set":[{"m":1},{"n":1}]}');
    expect(canonicalJson([new Set([member]), new Set([member])])).toBe(
      '[{"$set":[{"m":1}]},{"$set":[{"m":1}]}]',
    );
  });
});

describe("canonicalJson: what it refuses, and how it says so", () => {
  it("names the path, the reason and the code; the message holds no value", () => {
    const error = errorOf(() => canonicalJson({ a: [1, { b: Number.NaN }] }));
    expect(error.path).toBe(".a[1].b");
    expect(error.reason).toBe("a number that is not finite");
    expect(error.code).toBe("eval.surface-uncanonical");
    expect(SurfaceError.code).toBe("eval.surface-uncanonical");
    expect(error.name).toBe("SurfaceError");
    expect(error.message).toBe("[eval.surface-uncanonical] .a[1].b: a number that is not finite");
    expect(error).toBeInstanceOf(Error);
  });

  it("the root is named (root)", () => {
    expect(errorOf(() => canonicalJson(Number.NaN)).message).toBe(
      "[eval.surface-uncanonical] (root): a number that is not finite",
    );
    expect(errorOf(() => canonicalJson(Number.NaN)).path).toBe("");
  });

  it("a cause is kept when given, and absent when not", () => {
    const cause = new Error("inner");
    expect(new SurfaceError({ path: "p", reason: "r", cause }).cause).toBe(cause);
    expect("cause" in new SurfaceError({ path: "p", reason: "r" })).toBe(false);
  });

  it("each value it cannot say, with its path", () => {
    expect(errorOf(() => canonicalJson(Number.POSITIVE_INFINITY)).reason).toBe(
      "a number that is not finite",
    );
    expect(errorOf(() => canonicalJson(Number.NEGATIVE_INFINITY)).reason).toBe(
      "a number that is not finite",
    );
    const symbol = errorOf(() => canonicalJson({ k: Symbol("s") }));
    expect(symbol.path).toBe(".k");
    expect(symbol.reason).toBe("a symbol has no canonical form");
    const date = errorOf(() => canonicalJson([new Date(Number.NaN)]));
    expect(date.path).toBe("[0]");
    expect(date.reason).toBe("an invalid date");
    const instance = errorOf(() =>
      canonicalJson({
        i: new (class Box {
          readonly x = 1;
        })(),
      }),
    );
    expect(instance.path).toBe(".i");
    expect(instance.reason).toBe(
      "an object with a prototype of its own (a class instance) is not plain data",
    );
    expect(errorOf(() => canonicalJson(new Error("x"))).path).toBe("");
    expect(errorOf(() => canonicalJson(/re/)).path).toBe("");
    expect(errorOf(() => canonicalJson(new Promise(() => undefined))).path).toBe("");
  });

  it("a cycle, through an object, an array, a set and a map, with its path", () => {
    const object: Record<string, unknown> = {};
    object.self = object;
    expect(errorOf(() => canonicalJson(object))).toMatchObject({
      path: ".self",
      reason: "a cycle",
    });
    const array: unknown[] = [];
    array.push(array);
    expect(errorOf(() => canonicalJson(array))).toMatchObject({ path: "[0]", reason: "a cycle" });
    const set = new Set<unknown>();
    set.add(set);
    expect(errorOf(() => canonicalJson(set))).toMatchObject({ path: "{}", reason: "a cycle" });
    const map = new Map<unknown, unknown>();
    map.set("k", map);
    expect(errorOf(() => canonicalJson(map))).toMatchObject({
      path: "<value>",
      reason: "a cycle",
    });
    const keyed = new Map<unknown, unknown>();
    keyed.set(keyed, 1);
    expect(errorOf(() => canonicalJson(keyed))).toMatchObject({
      path: "<key>",
      reason: "a cycle",
    });
  });

  it("a path through a set or a map is told apart", () => {
    expect(errorOf(() => canonicalJson({ s: new Set([Number.NaN]) })).path).toBe(".s{}");
    expect(errorOf(() => canonicalJson({ m: new Map([["a", Number.NaN]]) })).path).toBe(
      ".m<value>",
    );
    expect(errorOf(() => canonicalJson({ m: new Map([[Number.NaN, 1]]) })).path).toBe(".m<key>");
  });

  it("a value visited again after a failed branch is not a cycle: the walk leaves what it left", () => {
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
    const bad = { n: Number.NaN };
    expect(() => canonicalJson({ one: bad })).toThrow(SurfaceError);
    expect(canonicalJson({ one: shared, two: shared })).toBe('{"one":{"a":1},"two":{"a":1}}');
  });
});

describe("canonicalJson: functions and classes", () => {
  it("a class is its name by default, or what `classId` says", () => {
    class Alpha {
      readonly x = 1;
    }
    expect(canonicalJson(Alpha)).toBe('{"$class":"Alpha"}');
    expect(canonicalJson({ k: Alpha }, { classId: (cls) => `id:${cls.name}` })).toBe(
      '{"k":{"$class":"id:Alpha"}}',
    );
    expect(
      canonicalJson(
        class {
          readonly x = 1;
        },
      ),
    ).toMatch(/^\{"\$class":"[^"]*"\}$/);
  });

  it("a class is told from a function whose name starts with `class`", () => {
    class Alpha {
      readonly x = 1;
    }
    const classy = (): number => 1;
    expect(canonicalJson(Alpha)).toContain("$class");
    expect(canonicalJson(classy, { functionDigest: () => "d" })).toBe('{"$fn":"d"}');
    // a class with a space or a brace after the word `class`
    expect(
      canonicalJson(
        class {
          readonly x = 1;
        },
      ),
    ).toContain("$class");
  });

  it("a function is its digest: the default one fails closed on a free name, a given one is taken as is", () => {
    const pure = (n: number): number => n * 2;
    expect(canonicalJson(pure)).toBe(`{"$fn":"${functionSourceDigest(pure)}"}`);
    expect(functionSourceDigest(pure)).toBe(sha256Hex(String(pure)));
    // a platform's line ending is no change of the function; any other whitespace is
    const lf = { toString: () => "(a) => {\n  return a;\n}" };
    const crlf = { toString: () => "(a) => {\r\n  return a;\r\n}" };
    const cr = { toString: () => "(a) => {\r  return a;\r}" };
    const spaced = { toString: () => "(a) => {\n return a;\n}" };
    const digestOf = (fake: object) => functionSourceDigest(fake as never);
    expect(digestOf(crlf)).toBe(digestOf(lf));
    expect(digestOf(cr)).toBe(digestOf(lf));
    expect(digestOf(spaced)).not.toBe(digestOf(lf));
    expect(canonicalJson({ f: pure }, { functionDigest: () => "custom" })).toBe(
      '{"f":{"$fn":"custom"}}',
    );
    const limit = 5;
    const closure = (n: number): boolean => n < limit;
    const error = errorOf(() => canonicalJson({ f: closure }));
    expect(error.path).toBe(".f");
    expect(error.reason).toBe(
      "a function that reads limit from outside itself: its source does not say what they hold",
    );
    expect(canonicalJson(closure, { functionDigest: () => "d" })).toBe('{"$fn":"d"}');
  });

  it("the reason names three free names at most and then an ellipsis", () => {
    const reasonOf = (source: string): string =>
      errorOf(() => canonicalJson(fromSource(source))).reason;
    expect(reasonOf("() => a + b + c")).toBe(
      "a function that reads a, b, c from outside itself: its source does not say what they hold",
    );
    expect(reasonOf("() => a + b + c + d")).toBe(
      "a function that reads a, b, c, … from outside itself: its source does not say what they hold",
    );
    expect(reasonOf("() => zed")).toBe(
      "a function that reads zed from outside itself: its source does not say what they hold",
    );
  });

  it("a native or a bound function has no source to digest", () => {
    const bound = errorOf(() => canonicalJson({ f: (() => 1).bind(null) }));
    expect(bound.path).toBe(".f");
    expect(bound.reason).toBe("a native or bound function has no source to digest");
    expect(errorOf(() => canonicalJson(Math.max)).reason).toBe(
      "a native or bound function has no source to digest",
    );
    expect(() => canonicalJson(Math.max, { functionDigest: () => "d" })).toThrow(/native or bound/);
  });

  it("a native function is refused even where the class check would come first", () => {
    expect(() => canonicalJson(Map)).toThrow(SurfaceError);
  });
});

describe("canonicalJson: what is a class and what is not", () => {
  const classId = { classId: () => "C" };
  const fn = { functionDigest: () => "d" };

  it("`class` followed by a space, a brace or a line break is a class, anything longer is not", () => {
    expect(canonicalJson(fromSource("class{}"), classId)).toBe('{"$class":"C"}');
    expect(canonicalJson(fromSource("class A{}"), classId)).toBe('{"$class":"C"}');
    expect(canonicalJson(fromSource("class\nA{}"), classId)).toBe('{"$class":"C"}');
    expect(canonicalJson(fromSource("class A extends Object {}"), classId)).toBe('{"$class":"C"}');
  });

  it("a method named like a class, a function with a class inside, are functions", () => {
    const { classify } = { classify: () => 1 };
    expect(canonicalJson(classify, { ...classId, ...fn })).toBe('{"$fn":"d"}');
    const holder = asFixture<Record<string, () => number>>(
      fromSource("({ classify() { return 1; } })"),
    );
    expect(canonicalJson(holder.classify, { ...classId, ...fn })).toBe('{"$fn":"d"}');
    const inner = fromSource("() => { class Inner { x = 1; } return Inner; }");
    expect(canonicalJson(inner, { ...classId, ...fn })).toBe('{"$fn":"d"}');
  });
});

describe("canonicalJson: entries of a map with keys of one text come in one order", () => {
  it("whichever was put in first", () => {
    const first = new Map<unknown, unknown>([
      [{ k: 1 }, "x"],
      [{ k: 1 }, "y"],
    ]);
    const second = new Map<unknown, unknown>([
      [{ k: 1 }, "y"],
      [{ k: 1 }, "x"],
    ]);
    expect(canonicalJson(first)).toBe('{"$map":[[{"k":1},"x"],[{"k":1},"y"]]}');
    expect(canonicalJson(second)).toBe(canonicalJson(first));
  });

  it("keys that are prefixes of each other sort by their text", () => {
    const map = new Map([
      ["ab", 1],
      ["a", 2],
      ["abc", 3],
    ]);
    expect(canonicalJson(map)).toBe('{"$map":[["a",2],["ab",1],["abc",3]]}');
    expect(canonicalJson(new Set(["ab", "a", "abc", "b"]))).toBe('{"$set":["a","ab","abc","b"]}');
  });
});

describe("digests", () => {
  it("sha256Hex of a text and of bytes", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });

  it("canonicalDigest is the hash of the canonical text", () => {
    expect(canonicalDigest({ b: 1, a: 2 })).toBe(sha256Hex('{"a":2,"b":1}'));
    expect(canonicalDigest(1, { functionDigest: () => "x" })).toBe(sha256Hex("1"));
    expect(canonicalDigest(() => 1, { functionDigest: () => "x" })).toBe(sha256Hex('{"$fn":"x"}'));
  });

  it("withoutKey leaves the other keys and leaves the original alone", () => {
    const original = { a: 1, b: 2, c: 3 };
    expect(withoutKey(original, "b")).toEqual({ a: 1, c: 3 });
    expect(original).toEqual({ a: 1, b: 2, c: 3 });
    expect(withoutKey(original, "zzz")).toEqual(original);
  });
});
