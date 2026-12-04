import { createHash } from "node:crypto";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { canonicalOrder, normalizedClosureText } from "../../src/analysis/closure-text.js";
import type { ClosureEntry } from "../../src/analysis/closure-types.js";
import { closureOfStatement } from "../../src/analysis/closure.js";
import { componentDigestsOf } from "../../src/analysis/source-digest.js";
import { normalizedTextOf } from "../../src/analysis/normalize.js";
import { projectOf } from "./project.js";

/**
 * #1467, decision 80 of #1453: the canonical order of a closure's entries and its text are what a digest is made of, so each part
 * of them is pinned on entries written by hand: which entries run when a file loads, in what order, which statements are no text.
 */

const parse = (file: string, text: string): ts.Statement[] => [
  ...ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true).statements,
];
const entry = (file: string, statement: ts.Statement, via: ClosureEntry["via"]): ClosureEntry => ({
  file,
  name: "x",
  kind: "statement",
  via,
  statement,
});
const namesOf = (entries: readonly ClosureEntry[]): string[] =>
  entries.map((one) => one.statement.getText());

describe("canonicalOrder", () => {
  const [bFirst, bSecond, bFn, bConst] = parse(
    "b.ts",
    "first();\nsecond();\nfunction fn() {}\nconst c = init();",
  ) as [ts.Statement, ts.Statement, ts.Statement, ts.Statement];
  const [aFirst, aFn] = parse("a.ts", "start();\nfunction other() {}") as [
    ts.Statement,
    ts.Statement,
  ];
  const files = ["b.ts", "a.ts"];

  it("keeps the declarations in the order they were met and puts the top-level code after them, file by file, in source order", () => {
    const all = [
      entry("a.ts", aFirst, "toplevel"),
      entry("b.ts", bSecond, "toplevel"),
      entry("b.ts", bFn, "root"),
      entry("b.ts", bConst, "reference"),
      entry("b.ts", bFirst, "module"),
      entry("a.ts", aFn, "reference"),
    ];
    expect(namesOf(canonicalOrder(all, files, false))).toEqual([
      "function fn() {}",
      "const c = init();",
      "function other() {}",
      "first();",
      "second();",
      "start();",
    ]);
  });

  it("does not move the root, nor what the walk met by a reference, whatever it is", () => {
    const all = [
      entry("b.ts", bFirst, "root"),
      entry("b.ts", bSecond, "reference"),
      entry("a.ts", aFirst, "toplevel"),
    ];
    expect(namesOf(canonicalOrder(all, files, false))).toEqual([
      "first();",
      "second();",
      "start();",
    ]);
  });

  it("keeps the root first though it is code that stands after code the walk met, and puts that code after it", () => {
    const all = [entry("b.ts", bFirst, "toplevel"), entry("b.ts", bSecond, "root")];
    expect(namesOf(canonicalOrder(all, files, false))).toEqual(["second();", "first();"]);
  });

  it("does not move a declaration that is no code, even where the walk met it by a file", () => {
    const all = [
      entry("b.ts", bConst, "module"),
      entry("b.ts", bFn, "module"),
      entry("b.ts", bFirst, "module"),
    ];
    expect(namesOf(canonicalOrder(all, files, false))).toEqual([
      "const c = init();",
      "function fn() {}",
      "first();",
    ]);
  });

  it("in a whole-file walk puts every statement a file runs in its order and keeps the functions where they are met", () => {
    const all = [
      entry("a.ts", aFirst, "module"),
      entry("b.ts", bConst, "module"),
      entry("b.ts", bFn, "module"),
      entry("b.ts", bSecond, "root"),
      entry("b.ts", bFirst, "module"),
      entry("a.ts", aFn, "module"),
    ];
    expect(namesOf(canonicalOrder(all, files, true))).toEqual([
      "function fn() {}",
      "second();",
      "function other() {}",
      "first();",
      "const c = init();",
      "start();",
    ]);
  });

  it("with an empty closure, or a root alone, is what it was given", () => {
    expect(canonicalOrder([], files, false)).toEqual([]);
    const root = entry("b.ts", bFirst, "root");
    expect(canonicalOrder([root], files, true)).toEqual([root]);
  });
});

describe("normalizedClosureText", () => {
  it("leaves out the statements that are no code of the closure and ends with the externals and the components, in that order", () => {
    const statements = parse(
      "a.ts",
      [
        'import a from "a";',
        'import b = require("b");',
        'export { c } from "c";',
        "interface I { x: number }",
        "type T = number;",
        "const kept = 1;",
        "function f() {}",
        "class K {}",
      ].join("\n"),
    );
    const entries = statements.map((one) => entry("a.ts", one, "module"));
    expect(
      normalizedClosureText({
        entries,
        externals: ["got#default", "fs#readFile"],
        opaque: ["component:Agent:A"],
      }),
    ).toBe(
      [
        ...statements.slice(5).map((one) => normalizedTextOf(one)),
        "external got#default",
        "external fs#readFile",
        "opaque component:Agent:A",
      ].join("\n"),
    );
  });

  it("is empty for nothing", () => {
    expect(normalizedClosureText({ entries: [], externals: [], opaque: [] })).toBe("");
  });
});

describe("componentDigestsOf: the digest of each component class", () => {
  const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
  const FILES = {
    "src/a.agent.ts": [
      'import { Agent } from "@agboss/core";',
      'import { helper } from "./helper.js";',
      '@Agent({ name: "a-agent" })',
      "export class A { run() { return helper(); } }",
    ].join("\n"),
    "src/helper.ts": "export const helper = () => 1;\n",
    "src/dyn.agent.ts": [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "dyn-agent" })',
      "export class Dyn { run(name: string) { return import(name); } }",
    ].join("\n"),
    "src/one.agent.ts": [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "one-agent" })',
      "export class Twin {}",
    ].join("\n"),
    "src/two.agent.ts": [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "two-agent" })',
      "export class Twin {}",
    ].join("\n"),
  };
  const project = projectOf(FILES);
  const digests = componentDigestsOf(project);
  const textOf = (path: string, name: string): { text: string; complete: boolean } => {
    const statement = project
      .sourceFile(path)
      ?.statements.find(
        (one): one is ts.ClassDeclaration => ts.isClassDeclaration(one) && one.name?.text === name,
      ) as ts.Statement;
    const closure = closureOfStatement(project, statement);
    return { text: normalizedClosureText(closure), complete: closure.complete };
  };

  it("is the sha-256 of its closure's text, with its class, its file and whether the closure is complete", () => {
    const { text, complete } = textOf("src/a.agent.ts", "A");
    expect(complete).toBe(true);
    expect(digests.get("A")).toEqual({
      className: "A",
      file: "src/a.agent.ts",
      digest: sha(text),
      complete: true,
    });
  });

  it("marks a closure that may miss code in the text, so it never equals a complete one", () => {
    const { text, complete } = textOf("src/dyn.agent.ts", "Dyn");
    expect(complete).toBe(false);
    expect(digests.get("Dyn")).toEqual({
      className: "Dyn",
      file: "src/dyn.agent.ts",
      digest: sha(`incomplete\n${text}`),
      complete: false,
    });
  });

  it("leaves out a name two classes share, and keeps the others", () => {
    expect(digests.has("Twin")).toBe(false);
    expect([...digests.keys()].sort()).toEqual(["A", "Dyn"]);
  });
});
