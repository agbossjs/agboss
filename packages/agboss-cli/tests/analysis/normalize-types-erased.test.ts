import ts from "typescript";
import { describe, expect, it } from "vitest";
import { normalizedTextOf } from "../../src/analysis/normalize.js";

/**
 * #997, decision 80 of #1453: what only the type checker reads is not part of a normalized text. Each way a source writes a type
 * is one row: the source with it normalizes to what the source without it does, and a look-alike that is code stays.
 */

const textOf = (source: string): string =>
  normalizedTextOf(ts.createSourceFile("a.ts", source, ts.ScriptTarget.ES2022, true));

describe("a source and the same source without what is only a type are one text", () => {
  it.each([
    ["a type alias", "type A = number;\nconst a = 1;", "const a = 1;"],
    ["an interface", "interface I { x: number }\nconst a = 1;", "const a = 1;"],
    ["an import type", 'import type { T } from "a";\nconst a = 1;', "const a = 1;"],
    ["an import type of a default", 'import type D from "a";\nconst a = 1;', "const a = 1;"],
    [
      "a type specifier of an import",
      'import { v, type T } from "a";\nuse(v);',
      'import { v } from "a";\nuse(v);',
    ],
    ["an export type", 'export type { T } from "a";\nconst a = 1;', "const a = 1;"],
    ["an export type of a local", "export type { T };\nconst a = 1;", "const a = 1;"],
    [
      "a type specifier of an export",
      "const v = 1;\nexport { v, type T };",
      "const v = 1;\nexport { v };",
    ],
    ["the implements of a class", "class A implements I {}", "class A {}"],
    [
      "the implements of a class that extends",
      "class A extends B implements I, J {}",
      "class A extends B {}",
    ],
    ["type arguments", "f<number>(x);", "f(x);"],
    ["type parameters", "function f<T>(a: T) { return a; }", "function f(a) { return a; }"],
    ["an annotation of a variable", "const a: number = 1;", "const a = 1;"],
    [
      "an annotation of a parameter and a return",
      "function f(a: number): string { return a; }",
      "function f(a) { return a; }",
    ],
    [
      "an optional parameter",
      "function f(a?: number) { return a; }",
      "function f(a) { return a; }",
    ],
    ["an optional method", "class A { m?(): void {} }", "class A { m() {} }"],
    [
      "an optional and a definite property",
      "class A { x?: number = 1; y!: string; }",
      "class A { x = 1; y; }",
    ],
    ["a definite variable", "let z!: number;", "let z;"],
    [
      "an as, a satisfies, a cast and a non-null",
      "const a = (b as number) satisfies unknown;\nconst c = <number>d;\nconst e = f!;",
      "const a = b;\nconst c = d;\nconst e = f;",
    ],
  ])("%s", (_name, withTypes, without) => {
    expect(textOf(withTypes)).toBe(textOf(without));
  });
});

describe("an import and an export of values stay", () => {
  it.each([
    ["an import of a value", 'import { v } from "a";', "ImportDeclaration"],
    ["a bare import", 'import "a";', "ImportDeclaration"],
    ["a default import", 'import d from "a";', "ImportDeclaration"],
    ["an export of values from a module", 'export { v } from "a";', "ExportDeclaration"],
    ["an export * from a module", 'export * from "a";', "ExportDeclaration"],
    ["a specifier of a value", 'import { v } from "a";', "ImportSpecifier"],
    ["an export specifier of a value", "const v = 1;\nexport { v };", "ExportSpecifier"],
    ["a class that extends", "class A extends B {}", "HeritageClause"],
  ])("%s", (_name, source, kind) => {
    expect(textOf(source)).toContain(kind);
  });
});

describe("a look-alike of a type is code and stays", () => {
  it.each([
    ["a less-than", "const a = b < c;", "<"],
    ["a greater-than", "const a = b > c;", ">"],
    ["a conditional's colon", "const a = b ? c : d;", ":"],
    ["a conditional's question mark", "const a = b ? c : d;", "?"],
    ["an object's colon", "const a = { b: 1 };", ":"],
    ["the extends of a class", "class A extends B {}", "extends"],
    ["an optional call", "a?.b();", "?."],
    ["a negation", "const a = !b;", "!"],
    ["a not-equal", "const a = b !== c;", "!=="],
    ["an arrow function's parameter's default", "const f = (a = 1) => a;", "="],
  ])("%s", (_name, source, token) => {
    expect(textOf(source).split(" ")).toContain(token);
  });

  it("a local type inside a function body is erased too, the code around it stays", () => {
    expect(textOf("function f() { type A = number; interface I {} return 1; }")).toBe(
      textOf("function f() { return 1; }"),
    );
  });
});
