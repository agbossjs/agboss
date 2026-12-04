import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  decoratorOptionsOf,
  fileFromOf,
  hasUnwrittenKeys,
  inlineCasesOf,
  promptFilesOf,
  propertyOf,
  stringOf,
  unwrapped,
  valueOf,
} from "../../src/eval/source-digest/suite-options.js";

/** What the source says of a suite or a judge without running it (#1467): the shapes the digest reads, one by one. */

const HEAD =
  'import { evalCase, inline } from "@agboss/core/eval";\nimport { other } from "./other.js";\n';

const fileOf = (code: string): ts.SourceFile =>
  ts.createSourceFile("x.ts", `${HEAD}${code}`, ts.ScriptTarget.ES2022, true);

/** The expression of `const x = <code>;`. */
function expression(code: string): ts.Expression {
  const statement = fileOf(`const x = ${code};`).statements.at(-1);
  if (statement === undefined || !ts.isVariableStatement(statement))
    throw new Error("no statement");
  const [declaration] = statement.declarationList.declarations;
  if (declaration?.initializer === undefined) throw new Error("no initializer");
  return declaration.initializer;
}

const object = (code: string): ts.ObjectLiteralExpression => {
  const found = unwrapped(expression(code));
  if (!ts.isObjectLiteralExpression(found)) throw new Error("not an object");
  return found;
};

describe("unwrapped, stringOf", () => {
  it("takes off parentheses, `as` and `satisfies`, however many", () => {
    expect(unwrapped(expression("(1)")).getText()).toBe("1");
    expect(unwrapped(expression("1 as number")).getText()).toBe("1");
    expect(unwrapped(expression("1 satisfies number")).getText()).toBe("1");
    expect(unwrapped(expression("((1 as number) satisfies number)")).getText()).toBe("1");
    expect(unwrapped(expression("f(1)")).getText()).toBe("f(1)");
    expect(unwrapped(expression("[1]")).getText()).toBe("[1]");
  });

  it("a string is its text, a template with no hole too; anything else is none", () => {
    expect(stringOf(expression('"a"'))).toBe("a");
    expect(stringOf(expression("`a`"))).toBe("a");
    expect(stringOf(expression('("a" as const)'))).toBe("a");
    expect(stringOf(expression("`a${1}`"))).toBeUndefined();
    expect(stringOf(expression("a"))).toBeUndefined();
    expect(stringOf(expression("1"))).toBeUndefined();
    expect(stringOf(undefined)).toBeUndefined();
  });
});

describe("properties of an object", () => {
  const options = object('{ a: 1, "b": 2, c() {}, d, [e]: 3, 4: 5, ...f, get g() { return 1; } }');

  it("is found by an identifier or a string key, in any form; a computed or a numeric key has no name", () => {
    expect(propertyOf(options, "a")?.getText()).toBe("a: 1");
    expect(propertyOf(options, "b")?.getText()).toBe('"b": 2');
    expect(propertyOf(options, "c")?.kind).toBe(ts.SyntaxKind.MethodDeclaration);
    expect(propertyOf(options, "d")?.kind).toBe(ts.SyntaxKind.ShorthandPropertyAssignment);
    expect(propertyOf(options, "e")).toBeUndefined();
    expect(propertyOf(options, "4")).toBeUndefined();
    expect(propertyOf(options, "g")?.kind).toBe(ts.SyntaxKind.GetAccessor);
    expect(propertyOf(options, "zz")).toBeUndefined();
  });

  it("the value is of a plain assignment alone", () => {
    expect(valueOf(options, "a")?.getText()).toBe("1");
    expect(valueOf(options, "b")?.getText()).toBe("2");
    expect(valueOf(options, "c")).toBeUndefined();
    expect(valueOf(options, "d")).toBeUndefined();
    expect(valueOf(options, "zz")).toBeUndefined();
  });

  it("a spread or a computed name leaves the keys not all written out", () => {
    expect(hasUnwrittenKeys(options)).toBe(true);
    expect(hasUnwrittenKeys(object("{ ...a }"))).toBe(true);
    expect(hasUnwrittenKeys(object("{ [a]: 1 }"))).toBe(true);
    expect(hasUnwrittenKeys(object('{ a: 1, "b": 2, c() {}, d }'))).toBe(false);
    expect(hasUnwrittenKeys(object("{}"))).toBe(false);
  });
});

describe("the options of a decorator", () => {
  const decorator = (code: string): ts.Decorator => {
    const statement = fileOf(`${code}\nclass A {}`).statements.at(-1);
    const found =
      statement !== undefined && ts.isClassDeclaration(statement)
        ? ts.getDecorators(statement)?.[0]
        : undefined;
    if (found === undefined) throw new Error("no decorator");
    return found;
  };

  it("is the object literal it is called with, through casts; any other form has none", () => {
    expect(decoratorOptionsOf(decorator("@D({ a: 1 })"))?.getText()).toBe("{ a: 1 }");
    expect(decoratorOptionsOf(decorator("@D(({ a: 1 }) as X)"))?.getText()).toBe("{ a: 1 }");
    expect(decoratorOptionsOf(decorator("@D(options)"))).toBeUndefined();
    expect(decoratorOptionsOf(decorator("@D([1])"))).toBeUndefined();
    expect(decoratorOptionsOf(decorator("@D()"))).toBeUndefined();
    expect(decoratorOptionsOf(decorator("@D"))).toBeUndefined();
  });
});

describe("the cases of a suite written out", () => {
  const names = (code: string): string[] | undefined =>
    inlineCasesOf(object(code))?.map((one) => one.name);

  it("an object or an evalCase of the framework, with a literal name, each once", () => {
    expect(
      names('{ cases: [{ name: "a" }, evalCase({ name: "b" }), ({ name: "c" }) as X] }'),
    ).toEqual(["a", "b", "c"]);
    expect(names("{}")).toEqual([]);
    expect(names("{ cases: [] }")).toEqual([]);
    const found = inlineCasesOf(object('{ cases: [{ name: "a" }] }'));
    expect(found?.[0]?.node.getText()).toBe('{ name: "a" }');
  });

  it.each([
    ["a spread element", '{ cases: [...more, { name: "a" }] }'],
    ["a call that builds them", "{ cases: build() }"],
    ["a name that is no literal", "{ cases: [{ name: n }] }"],
    ["a name twice in a case", '{ cases: [{ name: "a", name: "b" }] }'],
    ["a case with no name", "{ cases: [{ turns: [] }] }"],
    ["a computed key in a case", '{ cases: [{ name: "a", [k]: 1 }] }'],
    ["a spread in a case", '{ cases: [{ name: "a", ...more }] }'],
    ["two of one name", '{ cases: [{ name: "a" }, { name: "a" }] }'],
    ["an evalCase with two arguments", '{ cases: [evalCase({ name: "a" }, 1)] }'],
    ["an evalCase with none", "{ cases: [evalCase()] }"],
    ["an evalCase of a variable", "{ cases: [evalCase(x)] }"],
    ["another module's evalCase", '{ cases: [other({ name: "a" })] }'],
    ["a member call", '{ cases: [a.evalCase({ name: "a" })] }'],
    ["a spread in the options", '{ ...base, cases: [{ name: "a" }] }'],
    ["a computed key in the options", '{ [k]: 1, cases: [{ name: "a" }] }'],
    ["a method for cases", "{ cases() { return []; } }"],
    ["cases that are no list", "{ cases: x }"],
  ])("%s: not written out", (_name, code) => {
    expect(names(code)).toBeUndefined();
  });
});

describe("the files a case names", () => {
  it("every literal path of fileFrom, nested anywhere; one that is no literal is told", () => {
    expect(
      fileFromOf(expression('{ a: fileFrom("./a.png"), b: [{ c: fileFrom("./b.png") }] }')),
    ).toEqual({
      paths: ["./a.png", "./b.png"],
      dynamic: false,
    });
    expect(fileFromOf(expression("{ a: fileFrom(p), b: fileFrom('./b') }"))).toEqual({
      paths: ["./b"],
      dynamic: true,
    });
    expect(fileFromOf(expression("{ a: 1 }"))).toEqual({ paths: [], dynamic: false });
    expect(fileFromOf(expression('{ a: x.fileFrom("./a") }'))).toEqual({
      paths: [],
      dynamic: false,
    });
  });
});

describe("the prompt files of a judge", () => {
  const files = (code: string): readonly string[] | undefined => promptFilesOf(expression(code));

  it("a path is a file; a text is none; a list is each; an inline text is none", () => {
    expect(files('"./a.md"')).toEqual(["./a.md"]);
    expect(files('"../a.md"')).toEqual(["../a.md"]);
    expect(files('"/abs/a.md"')).toEqual(["/abs/a.md"]);
    expect(files('"a.md"')).toEqual([]);
    expect(files('"say ./a.md"')).toEqual([]);
    expect(files('"./a.md\\nmore"')).toEqual([]);
    expect(files('["./a.md", "text", inline("x"), "../b.md"]')).toEqual(["./a.md", "../b.md"]);
    expect(files("[]")).toEqual([]);
    expect(files('inline("x")')).toEqual([]);
    expect(files("inline`x`")).toEqual([]);
    expect(files('(["./a.md"] as const)')).toEqual(["./a.md"]);
  });

  it.each([
    ["a variable", "PROMPT"],
    ["a call of another function", 'build("./a.md")'],
    ["another module's inline", 'other("x")'],
    ["a member call", 'a.inline("x")'],
    ["a spread in a list", '["./a.md", ...more]'],
    ["a list with a variable", '["./a.md", PROMPT]'],
    ["a tagged template of another tag", "other`x`"],
    ["a number", "1"],
  ])("%s: its files cannot be told", (_name, code) => {
    expect(files(code)).toBeUndefined();
  });
});
