import { describe, expect, it } from "vitest";
import {
  closureOfStatement,
  declarationNamed,
  normalizedClosureText,
  type Closure,
} from "../../src/analysis/closure.js";
import { projectOf } from "./project.js";
import type { SourceProject } from "../../src/analysis/source-project.js";

const closureOf = (project: SourceProject, file: string, name: string): Closure => {
  const statement = declarationNamed(project, file, name);
  if (statement === undefined) throw new Error(`no ${name}`);
  return closureOfStatement(project, statement);
};

const names = (closure: Closure): string[] =>
  closure.entries.map((one) => `${one.file}#${one.name}`);

/** The names, sorted: the order is the canonical one (see closure-canonical.test.ts), not the subject here. */
const sortedNames = (closure: Closure): string[] => names(closure).sort();

describe("#997: the closure of a symbol is the code it can reach in the project", () => {
  const project = projectOf({
    "src/tool.ts": [
      'import { Tool } from "@agboss/core";',
      'import { Mailer } from "./mailer.js";',
      'import { LIMIT, retries } from "./config.js";',
      'import * as text from "./text.js";',
      'import { fmt as format } from "./barrel.js";',
      "export class Base { base() { return 1; } }",
      "const unused = 1;",
      "@Tool({ name: 'send' })",
      "export class SendTool extends Base {",
      "  constructor(private readonly mailer: Mailer) { super(); }",
      "  run(s: string) { return this.mailer.send(text.upper(s), LIMIT, retries(), format(s)); }",
      "}",
    ].join("\n"),
    "src/mailer.ts": [
      'import got from "got";',
      'import { deep } from "./deep.js";',
      "export class Mailer { send(a: string, ...rest: unknown[]) { return got(a, deep(), rest); } }",
      "export class Sibling {}",
    ].join("\n"),
    "src/deep.ts": "export const deep = () => 1;\nexport const never = 2;",
    "src/config.ts":
      "export const LIMIT = 3;\nexport function retries() { return LIMIT; }\nexport const other = 1;",
    "src/text.ts": "export const upper = (s: string) => s.toUpperCase();\nexport const lower = 1;",
    "src/barrel.ts": 'export { fmt } from "./fmt.js";\nexport { unrelated } from "./unrelated.js";',
    "src/fmt.ts": "export const fmt = (s: string) => s.trim();",
    "src/unrelated.ts": "export const unrelated = 1;",
  });

  it("follows references through classes, imports, aliases, barrels and namespaces, and no further", () => {
    expect(sortedNames(closureOf(project, "src/tool.ts", "SendTool"))).toEqual([
      "src/config.ts#LIMIT",
      "src/config.ts#retries",
      "src/deep.ts#deep",
      "src/fmt.ts#fmt",
      "src/mailer.ts#Mailer",
      "src/text.ts#upper",
      "src/tool.ts#Base",
      "src/tool.ts#SendTool",
    ]);
  });

  it("the root says it is the root; the others were reached by reference", () => {
    const closure = closureOf(project, "src/tool.ts", "SendTool");

    expect(closure.root).toMatchObject({
      file: "src/tool.ts",
      name: "SendTool",
      kind: "class",
      via: "root",
    });
    expect(closure.entries.filter((one) => one.via === "root")).toHaveLength(1);
    expect(closure.entries.find((one) => one.name === "Mailer")?.via).toBe("reference");
    expect(closure.files).toEqual([
      "src/config.ts",
      "src/deep.ts",
      "src/fmt.ts",
      "src/mailer.ts",
      "src/text.ts",
      "src/tool.ts",
    ]);
    expect(closure.complete).toBe(true);
  });

  it("a third-party package, the framework and a Node built-in are not followed", () => {
    const files = closureOf(project, "src/tool.ts", "SendTool").files;

    expect(files.every((file) => file.startsWith("src/"))).toBe(true);
  });

  it("the text of the closure changes when code it reaches changes, and not when code it does not reach does", () => {
    const before = normalizedClosureText(closureOf(project, "src/tool.ts", "SendTool"));
    const reached = projectOf({
      "a.ts": 'import { b } from "./b.js"; export class A { run() { return b(); } }',
      "b.ts": "export const b = () => 1;\nexport const c = () => 2;",
    });
    const reachedChanged = projectOf({
      "a.ts": 'import { b } from "./b.js"; export class A { run() { return b(); } }',
      "b.ts": "export const b = () => 9;\nexport const c = () => 2;",
    });
    const notReached = projectOf({
      "a.ts": 'import { b } from "./b.js"; export class A { run() { return b(); } }',
      "b.ts": "export const b = () => 1;\n// c changed\nexport const c = () => 3;",
    });
    const text = (one: SourceProject): string => normalizedClosureText(closureOf(one, "a.ts", "A"));

    expect(before).toContain("class Mailer");
    expect(text(reachedChanged)).not.toBe(text(reached));
    expect(text(notReached)).toBe(text(reached));
  });

  it("an unused sibling in the same file is not part of it", () => {
    expect(names(closureOf(project, "src/tool.ts", "SendTool"))).not.toContain(
      "src/tool.ts#unused",
    );
  });
});

describe("#997: what the checker cannot follow falls back to the whole module", () => {
  it("a dynamic import of a literal takes the module; one of a computed name makes the closure incomplete", () => {
    const project = projectOf({
      "a.ts": 'export const a = () => import("./lazy.js");',
      "lazy.ts": "export const one = 1;\nexport const two = 2;",
      "b.ts": "export const b = (name: string) => import(name);",
    });

    const lazy = closureOf(project, "a.ts", "a");

    expect(names(lazy)).toEqual(["a.ts#a", "lazy.ts#one", "lazy.ts#two"]);
    expect(lazy.entries.filter((one) => one.via === "module")).toHaveLength(2);
    expect(closureOf(project, "b.ts", "b").complete).toBe(false);
  });

  it("a namespace used as a value takes the module; a member access takes the member only", () => {
    const project = projectOf({
      "a.ts":
        'import * as m from "./m.js"; export const whole = () => m; export const part = () => m.one;',
      "m.ts": "export const one = 1;\nexport const two = 2;",
    });

    expect(names(closureOf(project, "a.ts", "whole"))).toEqual([
      "a.ts#whole",
      "m.ts#one",
      "m.ts#two",
    ]);
    expect(names(closureOf(project, "a.ts", "part"))).toEqual(["a.ts#part", "m.ts#one"]);
  });

  it("an alias with no target (the file is missing) falls back to nothing when the module is not the project's, to the module when it is", () => {
    const project = projectOf({
      "a.ts": 'import { gone } from "./b.js"; export const a = () => gone;',
      "b.ts": "export const present = 1;\nexport const other = 2;",
      "c.ts": 'import { gone } from "nowhere-package"; export const c = () => gone;',
    });

    expect(sortedNames(closureOf(project, "a.ts", "a"))).toEqual([
      "a.ts#a",
      "b.ts#other",
      "b.ts#present",
    ]);
    expect(names(closureOf(project, "c.ts", "c"))).toEqual(["c.ts#c"]);
  });
});

describe("#997: every kind of top-level declaration is told by what it is", () => {
  it("class, function, variables, enum, interface, type, namespace, default expression", () => {
    const project = projectOf({
      "a.ts": [
        'import { C, f, x, y, E, I, T, N } from "./k.js";',
        'import d from "./d.js";',
        "export const root = () => [C, f, x, y, E, d] as [I, T, typeof N];",
      ].join("\n"),
      "k.ts": [
        "export class C {}",
        "export function f() {}",
        "export const x = 1, y = 2;",
        "export enum E { A }",
        "export interface I {}",
        "export type T = string;",
        "export namespace N { export const n = 1; }",
      ].join("\n"),
      "d.ts": "export default 5;",
    });

    const closure = closureOf(project, "a.ts", "root");

    expect(closure.entries.map((one) => `${one.name}:${one.kind}`).sort()).toEqual(
      [
        "root:variable",
        "default:other",
        "C:class",
        "f:function",
        "x,y:variable",
        "E:enum",
        "I:interface",
        "T:type",
        "N:namespace",
      ].sort(),
    );
  });

  it("a statement outside the project is no closure", () => {
    const project = projectOf({ "a.ts": "export const a = 1;" });
    const stranger = projectOf({ "b.ts": "export const b = 1;" });
    const statement = stranger.sourceFile("b.ts")?.statements[0];

    expect(statement).toBeDefined();
    expect(() => closureOfStatement(project, statement as never)).toThrow("not in the project");
  });

  it("a name no declaration has is undefined; an import is not a declaration", () => {
    const project = projectOf({
      "a.ts": 'import { x } from "./b.js"; export const a = x;',
      "b.ts": "export const x = 1;",
    });

    expect(declarationNamed(project, "a.ts", "x")).toBeUndefined();
    expect(declarationNamed(project, "nope.ts", "a")).toBeUndefined();
  });
});
