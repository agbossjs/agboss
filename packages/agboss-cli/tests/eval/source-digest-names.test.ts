import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, sourceProject } from "./source-digest-project.js";

/**
 * #1467, Decision 125: the tables of names the grammar lets a closure use (`grammar-names.ts`, the built-in receivers of
 * `grammar-context.ts`). A table is data: every entry has its own row, so a name taken out of it, or a use the entry does not
 * allow, is one failing assertion.
 */

const CASE = "case:desk-eval-suite/refund-order-7";

/** The reasons the case is deferred for when `data.ts` says `text`. */
const reasonsOf = (text: string): readonly string[] => {
  const found = staticDigestsOf(sourceProject({ ...FILES, "eval-suites/data.ts": text }));
  expect(found.problems).toEqual([]);
  return found.deferred.get(CASE) ?? [];
};
const value = (code: string) => reasonsOf(`export const ORDER = ${code};\n`);

const RESERVED = ["constructor", "__proto__", "prototype"] as const;

describe("the reserved names", () => {
  it.each(RESERVED)("%s is no property to read and no key to write", (name) => {
    expect(value(`({}).${name}`).join("\n")).toContain(`${name} reaches the prototype chain`);
    expect(value(`{ a: { ${name}: 1 } }`).join("\n")).toContain(`${name} is a reserved key`);
  });
});

const AS_VALUE = "is a global used in a way outside the safe list";

/** What each safe global may be: the uses it allows (code that is in) and the ones it does not (code that is out). */
const GLOBAL_USES: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  ["undefined", ["[undefined]"], ["undefined.x", "undefined()"]],
  ["NaN", ["[NaN]"], ["NaN.toFixed(1)", "NaN()", "new NaN()"]],
  ["Infinity", ["[Infinity]"], ["Infinity.toFixed(1)", "Infinity()", "new Infinity()"]],
  [
    "JSON",
    ["JSON.stringify({})", "JSON.parse('1')"],
    ["JSON.rawJSON('1')", "[JSON]", "JSON()", "new JSON()"],
  ],
  ["Math", ["Math.max(1, 2)", "Math.PI", "Math.floor(1.5)"], ["[Math]", "Math()", "new Math()"]],
  [
    "Number",
    ["Number('1')", "[Number]", "Number.isInteger(1)", "Number.MAX_SAFE_INTEGER"],
    ["new Number(1)"],
  ],
  [
    "String",
    ["String(1)", "[String]", "String.fromCharCode(65)"],
    ["String.fromCodePoint(65)", "String.name", "new String('a')"],
  ],
  ["Boolean", ["Boolean(1)", "[Boolean]"], ["Boolean.name", "new Boolean(1)"]],
  [
    "Array",
    ["Array.isArray([])", "Array.from([1])", "Array.of(1)"],
    ["Array(1)", "[Array]", "new Array(1)", "Array.name"],
  ],
  [
    "Object",
    [
      "Object.keys({})",
      "Object.values({})",
      "Object.entries({})",
      "Object.fromEntries([])",
      "Object.freeze({})",
    ],
    ["Object.assign({}, {})", "Object({})", "[Object]", "new Object()"],
  ],
  ["Map", ["new Map()"], ["Map()", "[Map]", "Map.name"]],
  ["Set", ["new Set()"], ["Set()", "[Set]", "Set.name"]],
  ["Error", ["new Error('a')"], ["Error('a')", "[Error]", "Error.name"]],
  ["TypeError", ["new TypeError('a')"], ["TypeError('a')", "[TypeError]", "TypeError.name"]],
  ["RangeError", ["new RangeError('a')"], ["RangeError('a')", "[RangeError]", "RangeError.name"]],
];

describe("the safe globals: each is used as its entry says", () => {
  for (const [name, inside, outside] of GLOBAL_USES)
    describe(name, () => {
      it.each(inside)("%s is in the subset", (code) => {
        expect(value(code)).toEqual([]);
      });
      it.each(outside)("%s is outside the subset", (code) => {
        expect(value(code).join("\n")).toContain(`${name} ${AS_VALUE}`);
      });
    });
});

/**
 * The pure methods: each with a receiver of its kind. The receiver is a literal, so the checker proves its type, and the
 * call has to be in the subset.
 */
const ON_ARRAY = [
  "map((one) => one)",
  "filter((one) => one > 1)",
  "flatMap((one) => [one])",
  "find((one) => one > 1)",
  "findIndex((one) => one > 1)",
  "findLast((one) => one > 1)",
  "some((one) => one > 1)",
  "every((one) => one > 1)",
  "reduce((sum, one) => sum + one, 0)",
  "join(',')",
  "slice(1)",
  "concat([3])",
  "includes(1)",
  "indexOf(1)",
  "lastIndexOf(1)",
  "at(0)",
  "flat()",
  "keys()",
  "values()",
  "entries()",
  "toSorted()",
  "toReversed()",
] as const;
const ON_STRING = [
  "includes('a')",
  "indexOf('a')",
  "lastIndexOf('a')",
  "at(0)",
  "slice(1)",
  "concat('b')",
  "startsWith('a')",
  "endsWith('a')",
  "trim()",
  "trimStart()",
  "trimEnd()",
  "toLowerCase()",
  "toUpperCase()",
  "split(',')",
  "padStart(4)",
  "padEnd(4)",
  "repeat(2)",
  "replace('a', 'b')",
  "replaceAll('a', 'b')",
  "match(/a/u)",
  "localeCompare('b')",
  "toString()",
  "charAt(0)",
  "substring(1)",
] as const;

describe("the pure methods: each name of the table is a call that is in the subset", () => {
  it.each(ON_ARRAY)("an array: %s", (call) => {
    expect(value(`[1, 2].${call}`)).toEqual([]);
  });
  it.each(ON_STRING)("a string: %s", (call) => {
    expect(value(`"ab".${call}`)).toEqual([]);
  });
  it.each([
    ["a RegExp", "/a/u.test('a')"],
    ["a number", "(1).toFixed(2)"],
    ["a Map has", "new Map([[1, 2]]).has(1)"],
    ["a Map get", "new Map([[1, 2]]).get(1)"],
    ["a Set has", "new Set([1]).has(1)"],
    ["a Map keys", "new Map([[1, 2]]).keys()"],
    ["a Set values", "new Set([1]).values()"],
    ["a Map entries", "new Map([[1, 2]]).entries()"],
  ])("%s", (_name, code) => {
    expect(value(code)).toEqual([]);
  });

  it.each([
    ["push", "[1].push(2)"],
    ["sort", "[1].sort()"],
    ["splice", "[1].splice(0)"],
    ["forEach", "[1].forEach((one) => one)"],
    ["reverse", "[1].reverse()"],
    ["normalize", "'a'.normalize()"],
    ["toLocaleUpperCase", "'a'.toLocaleUpperCase()"],
    ["set", "new Map<number, number>().set(1, 2)"],
    ["add", "new Set<number>().add(1)"],
    ["delete", "new Set<number>().delete(1)"],
    ["clear", "new Map<number, number>().clear()"],
    ["exec", "/a/u.exec('a')"],
  ])("%s is not in the table", (_name, code) => {
    expect(value(code).join("\n")).toContain(
      "the callee is not an own function, a helper of the framework or a pure method of a built-in",
    );
  });
});

/** A function whose parameter has `type`, called with `init`: the call in its body is what the grammar judges. */
const withReceiver = (type: string, call: string, init: string): string =>
  `const read = (x: ${type}) => x.${call};\nexport const ORDER = read(${init});\n`;

describe("the receivers the checker proves are built-ins", () => {
  it.each([
    ["a ReadonlyArray", "readonly number[]", "map((one) => one)", "[1]"],
    ["an Array", "number[]", "map((one) => one)", "[1]"],
    ["a ReadonlyMap", "ReadonlyMap<string, number>", "get('a')", "new Map()"],
    ["a Map", "Map<string, number>", "get('a')", "new Map()"],
    ["a ReadonlySet", "ReadonlySet<number>", "has(1)", "new Set()"],
    ["a Set", "Set<number>", "has(1)", "new Set()"],
    ["a RegExp", "RegExp", "test('a')", "/a/u"],
    ["a String object type", "String", "trim()", "'a'"],
    ["a Number object type", "Number", "toFixed(1)", "1"],
    ["a string or undefined", "string | undefined", "trim()", "'a'"],
    ["a union of strings and numbers", "string | number", "toString()", "'a'"],
    ["a union of arrays", "number[] | string[]", "join(',')", "[1]"],
  ])("%s is in", (_name, type, call, init) => {
    expect(reasonsOf(withReceiver(type, call, init))).toEqual([]);
  });

  it.each([
    [
      "a union of an array and a type of the project",
      "number[] | { join(s: string): string }",
      "join(',')",
      "[1]",
    ],
    [
      "a type of the project with the name of a method",
      "{ map(x: number): number }",
      "map(1)",
      "{ map: (n) => n }",
    ],
    ["an object", "{ trim(): string }", "trim()", "{ trim: () => 'a' }"],
    ["a promise", "Promise<number>", "includes(1)", "Promise.resolve(1)"],
  ])("%s is out", (_name, type, call, init) => {
    expect(reasonsOf(withReceiver(type, call, init)).join("\n")).toContain(
      "the callee is not an own function",
    );
  });

  it("a type declared in the project under the name of a built-in is out", () => {
    const text = [
      "interface Map<K, V> { get(key: K): V | undefined }",
      "const local: Map<string, number> = { get: () => 1 };",
      "export const ORDER = local.get('a');",
      "",
    ].join("\n");
    expect(reasonsOf(text).join("\n")).toContain("the callee is not an own function");
  });
});

describe("a name of Object.prototype is no safe global, and a shorthand is a use of its name", () => {
  it.each(["toString", "valueOf", "hasOwnProperty", "constructor", "isPrototypeOf", "__proto__"])(
    "%s is a global outside the safe list",
    (name) => {
      expect(value(`[${name}]`).join("\n")).toContain(`${name} is a global outside the safe list`);
    },
  );
  it("a shorthand property reads the name it is written with", () => {
    expect(value("{ Math }").join("\n")).toContain(
      "Math is a global used in a way outside the safe list",
    );
    expect(value("{ NaN }")).toEqual([]);
    expect(value("{ a: NaN }")).toEqual([]);
  });
});
