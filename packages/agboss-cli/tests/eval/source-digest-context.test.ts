import ts from "typescript";
import { defined } from "../analysis/project.js";
import { describe, expect, it } from "vitest";
import { bindsValue, isOpaque, type Cx } from "../../src/eval/source-digest/grammar-context.js";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { projectOf } from "../analysis/project.js";
import { FILES, TSCONFIG, sourceProject } from "./source-digest-project.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/**
 * #1467, Decision 125: what makes a name a value of the project's own (`bindsValue`), what is a component the walk does not enter
 * (`isOpaque`), and how an identifier is read where a global, an alias, a declaration of a type or an ambient one stands.
 */

const CASE = "case:desk-eval-suite/refund-order-7";
const reasonsOf = (text: string, more: Readonly<Record<string, string>> = {}): string => {
  const found = staticDigestsOf(sourceProject({ ...FILES, "eval-suites/data.ts": text, ...more }));
  expect(found.problems).toEqual([]);
  return (found.deferred.get(CASE) ?? []).join("\n");
};

/** A project's tsconfig that tells a script from a module the old way: a file with no import and no export is a script. */
const LEGACY = JSON.stringify({
  compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, moduleDetection: "legacy" },
});

const GLOBAL = (name: string) => `${name} is a global`;

describe("bindsValue: what is a value of the project's own", () => {
  const project = projectOf({
    "src/mod.ts": [
      "export const value = 1;",
      "export interface Iface { a: number }",
      "export type Alias = number;",
      "export declare const ambientValue: number;",
      "export abstract class Abs { abstract run(): number; concrete() { return 1; } }",
      "export function overloaded(): void;",
      "export function overloaded() {}",
      "export namespace Ns { export const nsValue = 1; }",
      "export declare namespace Amb { const inner: number; }",
      "declare global { var globalVar: number }",
    ].join("\n"),
    "src/script.ts": "const scriptVar = 1;\n",
    "package.json": '{"name":"p"}',
    "tsconfig.json": LEGACY,
  });
  const source = (path: string): ts.SourceFile => defined(project.sourceFile(path));
  const exported = (name: string): ts.Declaration[] => {
    const module = defined(project.checker.getSymbolAtLocation(source("src/mod.ts")));
    const found = project.checker.getExportsOfModule(module).find((one) => one.name === name);
    return found?.declarations ?? [];
  };
  const memberOf = (cls: string, name: string): ts.Declaration => {
    const [declaration] = exported(cls);
    const found = (declaration as ts.ClassDeclaration).members.find(
      (one) => one.name?.getText() === name,
    );
    return found as ts.Declaration;
  };
  const nested = (outer: string, name: string): ts.Declaration => {
    const [declaration] = exported(outer);
    const body = (declaration as ts.ModuleDeclaration).body as ts.ModuleBlock;
    const statement = body.statements[0] as ts.VariableStatement;
    expect(statement.declarationList.declarations[0]?.name.getText()).toBe(name);
    return statement.declarationList.declarations[0] as ts.Declaration;
  };

  it("a constant, a class, a method with a body, a namespace's constant are", () => {
    expect(bindsValue(project, defined(exported("value")[0]))).toBe(true);
    expect(bindsValue(project, defined(exported("Abs")[0]))).toBe(true);
    expect(bindsValue(project, memberOf("Abs", "concrete"))).toBe(true);
    expect(bindsValue(project, nested("Ns", "nsValue"))).toBe(true);
  });
  it("an interface, a type alias, a signature with no body are not", () => {
    expect(bindsValue(project, defined(exported("Iface")[0]))).toBe(false);
    expect(bindsValue(project, defined(exported("Alias")[0]))).toBe(false);
    expect(bindsValue(project, memberOf("Abs", "run"))).toBe(false);
    const [signature, body] = exported("overloaded");
    expect(bindsValue(project, defined(signature))).toBe(false);
    expect(bindsValue(project, defined(body))).toBe(true);
  });
  it("what is declared with declare, or inside a declare, is not", () => {
    expect(bindsValue(project, defined(exported("ambientValue")[0]))).toBe(false);
    expect(bindsValue(project, nested("Amb", "inner"))).toBe(false);
  });
  it("a declaration of a file that is no module, or that is no file of the project, is not", () => {
    const script = project.checker
      .getSymbolsInScope(source("src/script.ts"), ts.SymbolFlags.Variable)
      .find((one) => one.name === "scriptVar");
    expect(bindsValue(project, defined(script?.declarations?.[0]))).toBe(false);
    const library = project.checker
      .getSymbolsInScope(source("src/mod.ts"), ts.SymbolFlags.Value)
      .find((one) => one.name === "Array");
    expect(bindsValue(project, defined(library?.declarations?.[0]))).toBe(false);
  });
});

describe("isOpaque: a declaration inside a component the walk does not enter", () => {
  const project = projectOf({
    "src/a.ts": "export class Held { run() { return 1; } }\nexport const other = 1;\n",
  });
  const file = defined(project.sourceFile("src/a.ts"));
  const [held, other] = asFixture<[ts.ClassDeclaration, ts.VariableStatement]>(file.statements);
  const asked: ts.Statement[] = [];
  const cx: Cx = {
    project,
    opaque: (statement) => {
      asked.push(statement);
      return statement === held ? "component:Agent:Held" : undefined;
    },
  };
  it("is the top-level statement the declaration is in that the boundary names", () => {
    expect(isOpaque(cx, held.members[0] as ts.Declaration)).toBe(true);
    expect(isOpaque(cx, held)).toBe(true);
    expect(isOpaque(cx, other.declarationList.declarations[0] as ts.Declaration)).toBe(false);
    expect(asked).toEqual([held, held, other]);
  });
  it("is none for a file, which is no statement's", () => {
    asked.length = 0;
    expect(isOpaque(cx, file)).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("a name read as a value", () => {
  it("a global that is a value is a value as an argument, a cast and a wrapped name, not as a callee or a made class", () => {
    expect(reasonsOf("export const ORDER = Math.max(NaN, Infinity);\n")).toBe("");
    expect(reasonsOf("export const ORDER = [NaN as number, (NaN), NaN!, -NaN];\n")).toBe("");
    expect(reasonsOf("export const ORDER = new Set(NaN);\n")).toBe("");
    expect(reasonsOf("export const ORDER = new Error(String(NaN));\n")).toBe("");
    expect(reasonsOf("export const ORDER = NaN();\n")).toContain(GLOBAL("NaN"));
    expect(reasonsOf("export const ORDER = new NaN();\n")).toContain(GLOBAL("NaN"));
  });

  it("an import under another name is a name given, not a use of the component", () => {
    expect(
      reasonsOf(
        'import { Refunds as R } from "../src/refunds.agent.js";\nexport const ORDER = 1;\n',
      ),
    ).toBe("");
    expect(
      reasonsOf(
        'export { Refunds as R } from "../src/refunds.agent.js";\nexport const ORDER = 1;\n',
      ),
    ).toBe("");
  });

  it("an alias that is a namespace import in any of its declarations is outside", () => {
    const text = [
      'import * as ns from "@agboss/core/eval";',
      'import { sameDecision as ns } from "@agboss/core/eval";',
      "export const ORDER = ns;",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toContain("ns is a namespace import");
  });

  it("an alias to a module nothing resolves is no component", () => {
    const text = 'import { nothing } from "nowhere";\nexport const ORDER = nothing;\n';
    expect(reasonsOf(text)).not.toContain("is a component used as more than a name");
  });

  it.each([
    [
      "an ambient constant",
      "declare const fetchy: () => number;\nexport const ORDER = fetchy();\n",
      "fetchy",
    ],
    [
      "an exported ambient constant",
      "export declare const fetchy: () => number;\nexport const ORDER = fetchy();\n",
      "fetchy",
    ],
    [
      "a constant of an ambient namespace",
      "declare namespace Amb { const fetchy: () => number }\nexport const ORDER = Amb.fetchy();\n",
      "Amb",
    ],
    ["an interface", "interface Foo { a: number }\nexport const ORDER = Foo;\n", "Foo"],
    ["a type alias", "type Foo = { a: number };\nexport const ORDER = Foo;\n", "Foo"],
    [
      "a global of a script",
      '/// <reference path="../src/globals.ts" />\nexport const ORDER = SCRIPT_VALUE;\n',
      "SCRIPT_VALUE",
    ],
  ])("%s is no value of the project's own: it is a global", (_name, text, name) => {
    expect(
      reasonsOf(text, {
        "src/globals.ts": "const SCRIPT_VALUE = 1;\n",
        "tsconfig.json": LEGACY,
      }),
    ).toContain(GLOBAL(name));
  });

  it("the key of a destructured parameter is no name read", () => {
    expect(reasonsOf("const f = ({ zzz: b }) => b;\nexport const ORDER = f({});\n")).toBe("");
  });

  it("a component that a class and an interface of one name make is a component", () => {
    const merged = [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "merged-agent" })',
      "export class Merged { static limit = 1; }",
      "export interface Merged { extra: number }",
      "",
    ].join("\n");
    expect(
      reasonsOf(
        'import { Merged } from "../src/merged.agent.js";\nexport const ORDER = Merged;\n',
        {
          "src/merged.agent.ts": merged,
        },
      ),
    ).toContain("Merged is a component used as more than a name");
  });

  it("a name that is a value in one of its declarations is a value of the project's own", () => {
    const text =
      "interface Foo { a: number }\nconst Foo = { a: 1 };\nexport const ORDER = Foo.a;\n";
    expect(reasonsOf(text)).toBe("");
  });
});

describe("a method call on a name", () => {
  const CALLEE = "the callee is not an own function";
  it("a member declared with no body is not an own function", () => {
    const text = [
      "abstract class A { abstract run(): number }",
      "const f = (a: A) => a.run();",
      "export const ORDER = f({ run: () => 1 } as A);",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toContain(CALLEE);
  });
  it("a root that is declared by a value of the project's own and by a type is not a name policed by the framework", () => {
    const text = [
      "interface Foo { go(): number }",
      "const Foo = { stay: () => 1 };",
      "export const ORDER = Foo.go();",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toContain(CALLEE);
  });
  it("a member of a module that is no file of the project is not an own function, whatever its declaration says", () => {
    const text =
      'import type { Shape } from "pkg";\nconst x = {} as Shape;\nexport const ORDER = x.fn();\n';
    expect(
      reasonsOf(text, {
        "node_modules/pkg/index.d.ts": "export interface Shape { fn: () => number }\n",
        "node_modules/pkg/package.json": '{"name":"pkg","types":"index.d.ts"}',
      }),
    ).toContain(CALLEE);
  });
  it("a built-in whose type the project adds to is no built-in's pure method", () => {
    const text = [
      "declare global { interface Array<T> { shout(): string } }",
      "export const ORDER = [1].join(',');",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toContain(CALLEE);
  });
});
