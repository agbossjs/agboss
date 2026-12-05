import { describe, expect, it } from "vitest";
import { ambientUsesOf } from "../../src/analysis/ambient.js";
import { projectOf } from "./project.js";

/**
 * #997: a name is an ambient use where it is read as a value — each position a name stands in, the names the language gives, the
 * places a name may be declared — one source each.
 */

const usesOf = (files: Record<string, string>): string[] => {
  const project = projectOf(files);
  const file = project.sourceFile("a.ts");
  if (file === undefined) throw new Error("no file");
  return ambientUsesOf(project, file).map((use) => `${use.chain}:${use.origin}`);
};
const usesIn = (source: string): string[] => usesOf({ "a.ts": source });

describe("a name stands where it is read, or where it only names a member, a label or a binding", () => {
  it.each([
    ["the object of a property access", "export const a = fetch.length;", ["fetch.length:lib"]],
    [
      "the name of a property access",
      "const other = { fetch: 1 };\nexport const a = other.fetch;",
      [],
    ],
    ["the value of a property of an object", "export const a = { b: fetch };", ["fetch:lib"]],
    [
      "a shorthand property, which is a read of the name it is written with",
      "export const a = { fetch };",
      ["fetch:lib"],
    ],
    [
      "the key of a destructured global, not a use of the key's name",
      "export const { fetch: g } = globalThis;",
      ["globalThis:unresolved"],
    ],
    ["the name of a property of an object", "export const a = { fetch: 1 };", []],
    ["an initialiser of a property of a class", "export class C { b = fetch; }", ["fetch:lib"]],
    ["the name of a property of a class", "export class C { fetch = 1; }", []],
    ["the name of a method of a class", "export class C { fetch() {} }", []],
    [
      "a default of a binding",
      "export const { b = fetch } = {} as { b?: unknown };",
      ["fetch:lib"],
    ],
    ["the key of a binding", "export const { fetch: g } = {} as { fetch: unknown };", []],
    ["a name that a binding takes", "export const { fetch } = {} as { fetch: unknown };", []],
    ["the parts of a qualified name", "export import Alias = Intl.Collator;", []],
    ["an export specifier", "export { Map as M };", []],
    ["a label and its break", "loop: for (;;) { break loop; }", []],
    ["a type", "export type T = Map<string, number>;", []],
  ])("%s", (_name, source, expected) => {
    expect(usesIn(source)).toEqual(expected);
  });
});

describe("the chain written from a name", () => {
  it("is the plain property names after it, and stops at a name that is not plain", () => {
    expect(usesIn("export const a = Math.max.name.length;")).toEqual(["Math.max.name.length:lib"]);
    expect(usesIn("export const a = Math.max(1).toFixed();")).toEqual(["Math.max:lib"]);
    expect(usesIn("export const a = Math['max'];")).toEqual(["Math:lib"]);
    expect(usesIn("export class A { static #p = 1; static m() { return Map.#p; } }")).toEqual([
      "Map:lib",
    ]);
  });
});

describe("a name the language gives is no ambient name, a name nothing declares is unresolved", () => {
  it.each([
    ["undefined", "export const a = undefined;", []],
    ["arguments", "export function f() { return arguments.length; }", []],
    [
      "a global of the language that has no declaration",
      "export const a = globalThis;",
      ["globalThis:unresolved"],
    ],
    ["a name nothing declares", "export const a = nothing.more;", ["nothing.more:unresolved"]],
  ])("%s", (_name, source, expected) => {
    expect(usesIn(source)).toEqual(expected);
  });
});

describe("where an ambient name is declared", () => {
  it("in the language's library, in an @types package, in both: the library's", () => {
    expect(usesIn("export const a = Date.now();")).toEqual(["Date.now:lib"]);
    const typed = (declaration: string): string[] =>
      usesOf({
        "node_modules/@types/fake/index.d.ts": `${declaration}\ndeclare const fakeGlobal: { run(): void };\n`,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { types: ["fake"], target: "ES2022", module: "NodeNext" },
        }),
        "a.ts": "export const a = [fakeGlobal.run(), Date.now()];",
      });
    expect(typed("")).toEqual(["fakeGlobal.run:types", "Date.now:lib"]);
    expect(typed("declare var Date: DateConstructor;")).toEqual([
      "fakeGlobal.run:types",
      "Date.now:lib",
    ]);
  });

  it("a name the project declares too is the project's: an augmentation of a global, a declaration of its own", () => {
    expect(
      usesIn("declare global { var Date: DateConstructor }\nexport const a = Date.now();"),
    ).toEqual([]);
    expect(usesIn("declare global { var shared: number }\nexport const a = shared;")).toEqual([]);
  });
});
