import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  declarationNamed,
  isErasedTypeNode,
  isTopLevelCode,
  kindOf,
  nameOf,
} from "../../src/analysis/closure-entry.js";
import { projectOf, defined } from "./project.js";

/** #997: what a top-level statement is called and which kind it is, and which nodes are types that run nothing. */

const statements = (text: string): ts.Statement[] => [
  ...ts.createSourceFile("a.ts", text, ts.ScriptTarget.ES2022, true).statements,
];

describe("kindOf, nameOf and isTopLevelCode of each kind of statement", () => {
  it.each([
    ["class A {}", "class", "A", false],
    ["function f() {}", "function", "f", false],
    ["const a = 1, b = 2;", "variable", "a,b", false],
    ["let { x } = y;", "variable", "{ x }", false],
    ["enum E { A }", "enum", "E", false],
    ["interface I {}", "interface", "I", false],
    ["type T = number;", "type", "T", false],
    ["namespace N {}", "namespace", "N", false],
    ["declare module 'm' {}", "namespace", "'m'", false],
    ["run();", "statement", "(statement)", true],
    ["if (a) { b(); }", "statement", "(statement)", true],
    ["for (;;) {}", "statement", "(statement)", true],
    ["export default 1;", "other", "default", true],
    ["export default class {}", "class", "default", false],
    ["export = x;", "other", "default", true],
    ["import a from 'a';", "other", "default", false],
    ["export { a };", "other", "default", false],
    ["export * from 'a';", "other", "default", false],
    ["import e = require('e');", "other", "e", false],
    [";", "other", "default", false],
  ])("%s is a %s named %s, top-level code: %s", (text, kind, name, isCode) => {
    const [statement] = statements(text) as [ts.Statement];
    expect(kindOf(statement)).toBe(kind);
    expect(nameOf(statement)).toBe(name);
    expect(isTopLevelCode(statement)).toBe(isCode);
  });
});

describe("declarationNamed", () => {
  const project = projectOf({
    "a.ts": [
      'import { Imported } from "./b.js";',
      "export class A {}",
      "const x = 1, y = 2;",
      "export default class {}",
      "run();",
      "function f() {}",
    ].join("\n"),
    "b.ts": "export class Imported {}\n",
  });
  it("finds the statement that declares a name, one of several of a variable statement too", () => {
    expect(declarationNamed(project, "a.ts", "A")?.getText()).toBe("export class A {}");
    expect(declarationNamed(project, "a.ts", "y")?.getText()).toBe("const x = 1, y = 2;");
    expect(declarationNamed(project, "a.ts", "f")?.getText()).toBe("function f() {}");
    expect(declarationNamed(project, "a.ts", "default")?.getText()).toBe("export default class {}");
  });
  it("is none for a name nothing declares, for an import's name, and for a file that is not there", () => {
    expect(declarationNamed(project, "a.ts", "nothing")).toBeUndefined();
    expect(declarationNamed(project, "a.ts", "Imported")).toBeUndefined();
    expect(declarationNamed(project, "nope.ts", "A")).toBeUndefined();
  });
});

describe("isErasedTypeNode", () => {
  const file = ts.createSourceFile(
    "a.ts",
    [
      "class C extends Base implements Face {}",
      "interface I extends Other {}",
      "const v = Function<string>;",
      "const w: number = 1;",
      "type K = Generic<string>;",
    ].join("\n"),
    ts.ScriptTarget.ES2022,
    true,
  );
  const all: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    all.push(node);
    ts.forEachChild(node, collect);
  };
  collect(file);
  const first = (test: (node: ts.Node) => boolean): ts.Node => defined(all.find(test));
  const heritage = (owner: (node: ts.Node) => boolean, token: ts.SyntaxKind) =>
    first(
      (node) =>
        ts.isExpressionWithTypeArguments(node) &&
        ts.isHeritageClause(node.parent) &&
        owner(node.parent.parent) &&
        node.parent.token === token,
    );
  it("a type is erased, a value is not", () => {
    expect(isErasedTypeNode(first((node) => node.kind === ts.SyntaxKind.NumberKeyword))).toBe(true);
    expect(isErasedTypeNode(first((node) => ts.isTypeReferenceNode(node)))).toBe(true);
    expect(isErasedTypeNode(first((node) => ts.isIdentifier(node) && node.text === "v"))).toBe(
      false,
    );
    expect(isErasedTypeNode(first(ts.isClassDeclaration))).toBe(false);
  });
  it("a base class of a class is a value, what a class implements and what an interface extends are types", () => {
    expect(isErasedTypeNode(heritage(ts.isClassDeclaration, ts.SyntaxKind.ExtendsKeyword))).toBe(
      false,
    );
    expect(isErasedTypeNode(heritage(ts.isClassDeclaration, ts.SyntaxKind.ImplementsKeyword))).toBe(
      true,
    );
    expect(
      isErasedTypeNode(heritage(ts.isInterfaceDeclaration, ts.SyntaxKind.ExtendsKeyword)),
    ).toBe(true);
  });
  it("an instantiation expression is a value", () => {
    expect(
      isErasedTypeNode(
        first(
          (node) => ts.isExpressionWithTypeArguments(node) && ts.isVariableDeclaration(node.parent),
        ),
      ),
    ).toBe(false);
  });
});
