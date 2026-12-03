import ts from "typescript";
import { describe, expect, it } from "vitest";
import { normalizedTextOf } from "../../src/analysis/normalize.js";

const textOf = (source: string, path = "a.ts"): string => {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const [statement] = file.statements;
  if (statement === undefined) throw new Error("no statement");
  return normalizedTextOf(statement);
};

describe("#997: normalized source ignores trivia and nothing else", () => {
  it("whitespace, line breaks, comments and JSDoc do not matter", () => {
    const tight = "export class A { run(x: number) { return x + 1; } }";
    const loose = `/** The A. */
export class A {
  // runs
  run(x: number) {
    /* add */ return x
      + 1;
  }
}`;

    expect(textOf(loose)).toBe(textOf(tight));
  });

  it("the quotes of a string literal do not matter; its value does", () => {
    expect(textOf("const a = 'x';")).toBe(textOf('const a = "x";'));
    expect(textOf("const a = `x`;")).toBe(textOf('const a = "x";'));
    expect(textOf("const a = 'x';")).not.toBe(textOf("const a = 'y';"));
  });

  it("a module specifier has POSIX separators", () => {
    expect(textOf('import { a } from ".\\\\dir\\\\a.js";')).toBe(
      textOf('import { a } from "./dir/a.js";'),
    );
  });

  it("any change of code changes the text: a name, an operator, a call, a decorator", () => {
    const base = textOf("export class A { run() { return f(1); } }");

    expect(textOf("export class A { go() { return f(1); } }")).not.toBe(base);
    expect(textOf("export class A { run() { return f(2); } }")).not.toBe(base);
    expect(textOf("export class A { run() { return g(1); } }")).not.toBe(base);
    expect(textOf("@D() export class A { run() { return f(1); } }")).not.toBe(base);
    expect(textOf("const a = 1 + 2;")).not.toBe(textOf("const a = 1 - 2;"));
  });

  it("template literals keep their text and holes", () => {
    expect(textOf("const a = `x${b}y`;")).not.toBe(textOf("const a = `x${c}y`;"));
    expect(textOf("const a = `x${b}y`;")).not.toBe(textOf("const a = `x${b}z`;"));
  });
});
