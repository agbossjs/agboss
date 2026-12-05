import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  closureOfNodes,
  closureOfStatement,
  declarationNamed,
} from "../../src/analysis/closure.js";
import { projectOf, defined } from "./project.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/**
 * #1467: a whole-file walk. Which imports load their module for what it does — by the names an import binds and by which of them
 * the code uses as a value — what the statement of a root is, and what the runtime may resolve otherwise than the compiler.
 */

const shape = (found: {
  entries: readonly { via: string; kind: string; name: string; file: string }[];
}) => found.entries.map((one) => `${one.via}:${one.kind}:${one.name}@${one.file}`);

describe("an import is loaded for what its module does when none of the names it binds is used as a value", () => {
  const project = projectOf({
    "a.ts": [
      'import d1 from "p1";',
      'import d2 from "p2";',
      'import * as n3 from "p3";',
      'import * as n4 from "p4";',
      'import { a5 } from "p5";',
      'import { a6 } from "p6";',
      'import { type T7 } from "p7";',
      'import type { T8 } from "p8";',
      'import d9, { a9 } from "p9";',
      'import d10, { a10 } from "p10";',
      'import d11, * as n11 from "p11";',
      'import "p12";',
      'import { a13, b13 } from "p13";',
      'import { type T14, a14 } from "p14";',
      'import type D15 from "p15";',
      'export { x16 } from "p16";',
      'export type { T17 } from "p17";',
      'export * from "p18";',
      'export * as ns19 from "p19";',
      'import eq20 = require("p20");',
      'import type eq21 = require("p21");',
      'import { Val } from "p22";',
      'import { a23 } from "p23";',
      'import { type T24 } from "p24";',
      "unresolvedName();",
      "T24;",
      "let t: T7 | T8 | T14 | D15 | Val | undefined;",
      "export const used = [t, d2, n4, a6, a9, d10, n11, a13, a14];",
      "export class Root {}",
    ].join("\n"),
  });
  const found = closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")), {
    wholeFiles: {},
  });

  it.each([
    ["p1", "a default import nothing uses"],
    ["p3", "a namespace import nothing uses"],
    ["p5", "a named import nothing uses"],
    ["p7", "a type specifier, which binds nothing at run time"],
    ["p12", "a bare import"],
    ["p16", "a re-export"],
    ["p18", "an export * from"],
    ["p19", "an export * as from"],
    ["p20", "an import = require()"],
    ["p22", "a value imported and used only as a type"],
    ["p23", "a named import nothing uses, beside a name that resolves to nothing"],
    ["p24", "a type specifier, used as a value, which binds nothing"],
  ])("%s, %s, is loaded: its module's line is a side effect's", (module) => {
    expect(found.externals).toContain(`${module}#(side-effect)`);
  });

  it.each([
    ["p2", "a default import used"],
    ["p4", "a namespace import used"],
    ["p6", "a named import used"],
    ["p8", "import type"],
    ["p9", "a default import beside a named one that is used"],
    ["p10", "a named import beside a default that is used"],
    ["p11", "a default import beside a namespace that is used"],
    ["p13", "two named imports, one used"],
    ["p14", "a type specifier beside a value that is used"],
    ["p15", "a default import of a type"],
    ["p17", "export type from"],
    ["p21", "import type = require()"],
  ])("%s, %s, is not loaded for its effect", (module) => {
    expect(found.externals).not.toContain(`${module}#(side-effect)`);
  });

  it("what is used is an external line of its own name", () => {
    expect(found.externals).toEqual(
      expect.arrayContaining([
        "p2#default",
        "p4#*",
        "p6#a6",
        "p9#a9",
        "p10#default",
        "p11#*",
        "p13#a13",
        "p14#a14",
      ]),
    );
  });
});

describe("the statement a root is in is the root's own text; a statement of another file is not", () => {
  const project = projectOf({
    "a.ts": [
      "const first = 1;",
      "first;",
      "export const OPTIONS = { a: 1, b: () => OPTIONS.a };",
      "after();",
    ].join("\n"),
    "b.ts": [
      'import "./a.js";',
      "// a long comment, to put the statement below where the root of the other file lies, ..........................",
      "const wide = { padding: 1, padded: 2, more: 3, evenMore: 4 };",
      "wide;",
    ].join("\n"),
  });
  const file = defined(project.sourceFile("a.ts"));
  const [first, expression, options, after] = asFixture<
    [ts.VariableStatement, ts.ExpressionStatement, ts.VariableStatement, ts.ExpressionStatement]
  >(file.statements);
  const initializer = options.declarationList.declarations[0]?.initializer as ts.Node;

  it("a root inside a statement keeps that statement out, the others of its file in", () => {
    const found = closureOfNodes(project, [initializer], { wholeFiles: {} });
    expect(shape(found)).toEqual(
      expect.arrayContaining(["module:variable:first@a.ts", "module:statement:(statement)@a.ts"]),
    );
    expect(shape(found)).not.toContain("module:variable:OPTIONS@a.ts");
  });

  it("a root that is a statement itself is left out too, the statements next to it are not", () => {
    const found = closureOfNodes(project, [expression], { wholeFiles: {} });
    expect(shape(found)).toEqual([
      "module:variable:first@a.ts",
      "module:variable:OPTIONS@a.ts",
      "module:statement:(statement)@a.ts",
    ]);
    expect(first).toBeDefined();
    expect(after).toBeDefined();
  });

  it("a statement of another file is swept, whatever place the root has in its own file", () => {
    const b = defined(project.sourceFile("b.ts"));
    const found = closureOfNodes(project, [b.statements[1] as ts.Node], { wholeFiles: {} });
    expect(shape(found)).toEqual(
      expect.arrayContaining(["module:variable:first@a.ts", "module:variable:OPTIONS@a.ts"]),
    );
  });
});

describe("a statement of another file is swept though the root's place in its own file is inside it", () => {
  const pad = "x".repeat(300);
  const project = projectOf({
    "a.ts": `const first = 1;\nexport const BIG = "${pad}";\nafter();\n`,
    "b.ts": 'import "./a.js";\nexport const small = 1;\n',
  });
  it("by the position of the root, in the file of the root only", () => {
    const small = defined(project.sourceFile("b.ts")).statements[1] as ts.Node;
    const found = closureOfNodes(project, [small], { wholeFiles: {} });
    expect(shape(found)).toEqual(
      expect.arrayContaining(["module:variable:BIG@a.ts", "module:variable:first@a.ts"]),
    );
  });
});

describe("a whole file is walked functions first, by text, then every statement as the file has it", () => {
  const project = projectOf({
    "a.ts": [
      "const z = bad1;",
      "function b() { return bad2; }",
      "class K { m() { return bad3; } }",
      "function a2() { return bad4; }",
      "export class Root {}",
    ].join("\n"),
  });
  it("what is met is told in that order", () => {
    const found = closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")), {
      wholeFiles: {},
      vouch: (node) =>
        ts.isIdentifier(node) && node.text.startsWith("bad") ? node.text : undefined,
    });
    expect(found.reasons).toEqual(["bad4", "bad2", "bad1", "bad3"]);
  });
});

describe("a whole file puts its entries functions first, by text, then every statement as the file has it", () => {
  const project = projectOf({
    "a.ts": [
      "const z = 1;",
      "function b() { return 1; }",
      "class K {}",
      "function a2() { return 2; }",
      "export class Root {}",
    ].join("\n"),
  });
  it("in that order", () => {
    const found = closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")), {
      wholeFiles: {},
    });
    expect(shape(found)).toEqual([
      "root:class:Root@a.ts",
      "module:function:a2@a.ts",
      "module:function:b@a.ts",
      "module:variable:z@a.ts",
      "module:class:K@a.ts",
    ]);
  });
});
