import ts from "typescript";
import { describe, expect, it } from "vitest";
import { normalizedTextOf } from "../../src/analysis/normalize.js";

/** The text of the whole file: every statement but a stray `;` (the closure takes no such statement). */
const textOf = (source: string): string => {
  const file = ts.createSourceFile("a.ts", source, ts.ScriptTarget.Latest, true);
  return file.statements
    .filter((one) => !ts.isEmptyStatement(one))
    .map((one) => normalizedTextOf(one))
    .join("\n");
};

const same = (left: string, right: string): void => {
  expect(textOf(left)).toBe(textOf(right));
};
const differ = (left: string, right: string): void => {
  expect(textOf(left)).not.toBe(textOf(right));
};

describe("F1: optional semicolons", () => {
  it("a statement written with or without its semicolon is one text", () => {
    same("const a = 1;\nlet b = a;\nb++;\nf(b);", "const a = 1\nlet b = a\nb++\nf(b)");
    same(
      "class A { x = 1; y: number; m() { return 1; } }",
      "class A { x = 1\n y: number\n m() { return 1 } }",
    );
    same(
      'import { a } from "./a.js";\nexport { a };\nexport default a;',
      'import { a } from "./a.js"\nexport { a }\nexport default a',
    );
    same(
      "type T = string;\ninterface I { a: 1; b: 2 }",
      "type T = string\ninterface I { a: 1, b: 2 }",
    );
    same("do { x(); } while (y);", "do { x() } while (y)");
    same("function f() { throw e; }", "function f() { throw e }");
    same("class A { m(): void; m(x?: 1) {} };", "class A { m(): void\n m(x?: 1) {} }");
  });

  it("a stray semicolon between statements is nothing", () => {
    same("a();;\nb();", "a();\nb();");
    same("{ a(); ; }", "{ a() }");
  });

  it("an ASI hazard is a different program and a different text", () => {
    differ("const a = b\n(c)", "const a = b;\n(c)");
    differ("const a = b\n[c].d()", "const a = b;\n[c].d()");
    differ("function f() { return\nx }", "function f() { return x }");
    differ("a\n`t`", "a;\n`t`");
  });

  it("a semicolon that is code stays: for(;;) and the empty body of a loop or an if", () => {
    differ("for (;;) f();", "for (f();;) ;");
    differ("for (let i = 0; i < n; i++) f();", "for (let i = 0; i < n; i++) ;f();");
    differ("if (a) ; else b();", "if (a) b();");
    differ("while (a) ;", "while (a) {}");
  });
});

describe("F2: trailing commas", () => {
  it("in arguments, parameters, arrays, objects, imports, enums, type lists and type members", () => {
    same("f(a, b,);", "f(a, b);");
    same("function f(a, b,) {}", "function f(a, b) {}");
    same("const x = [1, 2,];", "const x = [1, 2];");
    same("const x = { a: 1, b: 2, };", "const x = { a: 1, b: 2 };");
    same('import { a, b, } from "x";', 'import { a, b } from "x";');
    same("export { a, b, };", "export { a, b };");
    same("enum E { A, B, }", "enum E { A, B }");
    same("function f<A, B,>(x: A) {}", "function f<A, B>(x: A) {}");
    same("type T = { a: 1, b: 2, };", "type T = { a: 1; b: 2 };");
    same("const [a, b,] = c;", "const [a, b] = c;");
    same("const t: [1, 2,] = x;", "const t: [1, 2] = x;");
  });

  it("a comma that means something stays: an array hole, a comma expression, one more argument", () => {
    differ("const x = [1, , 2];", "const x = [1, 2];");
    differ("const x = [1,,];", "const x = [1,];");
    differ("f(a, b);", "f(a);");
    differ("f((a, b));", "f(a, b);");
    differ("const x = { a: 1, b: 2 };", "const x = { a: 1 };");
  });
});

describe("F3: redundant parentheses", () => {
  it("around an operand, a call argument, a returned value, an arrow parameter or a type", () => {
    same("const x = (a);", "const x = a;");
    same("const x = (a + b) * c;", "const x = ((a + b)) * c;");
    same("f((a));", "f(a);");
    same("const f = () => (1);", "const f = () => 1;");
    same("const f = (x) => x;", "const f = x => x;");
    same("const f = async (x) => x;", "const f = async x => x;");
    same("const x = (a.b).c;", "const x = a.b.c;");
    same("type T = (A) | (B);", "type T = A | B;");
    same("const x = (await y);", "const x = await y;");
  });

  it("parentheses that group stay different from the code without them", () => {
    differ("const x = (a + b) * c;", "const x = a + b * c;");
    differ("f((a, b));", "f(a, b);");
    differ("const x = (a, b);", "const x = a;");
    differ("const x = (await y).z;", "const x = await y.z;");
    differ("const f = () => ({ a: 1 });", "const f = () => { a: 1 };");
    differ("const x = (a ?? b) || c;", "const x = a ?? (b || c);");
    differ("const x = -(a ** 2);", "const x = (-a) ** 2;");
    differ("new (f())();", "new f()();");
    differ("const x = (a, b).c;", "const x = a, b.c;");
  });

  it("parentheses that end an optional chain stay: (a?.b).c is not a?.b.c", () => {
    differ("const x = (a?.b).c;", "const x = a?.b.c;");
    differ("(a?.b)();", "a?.b();");
    differ("const x = (a?.b)!;", "const x = a?.b!;");
    same("const x = (a?.b);", "const x = a?.b;");
    same("const x = ((a?.b).c);", "const x = (a?.b).c;");
  });
});
