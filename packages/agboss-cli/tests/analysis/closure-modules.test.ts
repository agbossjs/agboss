import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  importTargetOf,
  importsOf,
  packageOf,
  reachableFiles,
  reachableImports,
} from "../../src/analysis/module-graph.js";
import { projectOf, defined } from "./project.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/**
 * #997, #1467: the import graph, one function at a time — the package a specifier names, where an import leads, each form an import
 * is written in, and the files a file reaches with and without its type imports.
 */

describe("packageOf: the package a specifier names, without its subpath", () => {
  it.each([
    ["pkg", "pkg"],
    ["pkg/sub", "pkg"],
    ["pkg/sub/deeper", "pkg"],
    ["@scope/pkg", "@scope/pkg"],
    ["@scope/pkg/sub", "@scope/pkg"],
    ["@scope", "@scope"],
    ["scope/pkg", "scope"],
    ["", ""],
  ])("%s is %s", (specifier, expected) => {
    expect(packageOf(specifier)).toBe(expected);
  });
});

describe("importTargetOf: where an import leads", () => {
  const project = projectOf({
    "src/a.ts": "export const a = 1;",
    "src/b.ts": "export const b = 1;",
  });
  const from = defined(project.sourceFile("src/a.ts"));
  it.each([
    ["node:fs", { kind: "builtin", module: "fs" }],
    ["fs", { kind: "builtin", module: "fs" }],
    ["node:fs/promises", { kind: "builtin", module: "fs/promises" }],
    ["path", { kind: "builtin", module: "path" }],
    ["node:test", { kind: "builtin", module: "test" }],
    ["test", { kind: "package", module: "test" }],
    ["sqlite", { kind: "package", module: "sqlite" }],
    ["node:sqlite", { kind: "builtin", module: "sqlite" }],
    ["node:made-up", { kind: "package", module: "node:made-up" }],
    ["fsnode:", { kind: "package", module: "fsnode:" }],
    ["@agboss/core", { kind: "agboss", module: "@agboss/core" }],
    ["@agboss/core/eval", { kind: "agboss", module: "@agboss/core/eval" }],
    ["@agbossx/core", { kind: "package", module: "@agbossx/core" }],
    ["got", { kind: "package", module: "got" }],
    ["@scope/pkg/sub", { kind: "package", module: "@scope/pkg/sub" }],
    ["./b.js", { kind: "project", path: "src/b.ts" }],
    ["./b", { kind: "project", path: "src/b.ts" }],
    ["./missing.js", { kind: "unresolved" }],
    ["../outside.js", { kind: "unresolved" }],
    ["/abs/missing.js", { kind: "unresolved" }],
  ])("%s leads to %j", (specifier, expected) => {
    expect(importTargetOf(project, from, specifier)).toEqual(expected);
  });
});

describe("importsOf: each way a file loads a module", () => {
  const project = projectOf({
    "src/b.ts": "export const b = 1; export type T = number;",
    "src/t.ts": [
      'import a from "./b.js";',
      'import type { T } from "./b.js";',
      'import { type U } from "./b.js";',
      'import { type V, w } from "./b.js";',
      'import def, { type X } from "./b.js";',
      'import * as ns from "./b.js";',
      'import {} from "./b.js";',
      'import "./b.js";',
      'import type D from "./b.js";',
      'export * from "./b.js";',
      'export type { T } from "./b.js";',
      'export { w } from "./b.js";',
      'export * as q from "./b.js";',
      'import e = require("./b.js");',
      'import type e2 = require("./b.js");',
      'export const d = import("./b.js");',
      "export const dd = import(name);",
      'export const r = require("./b.js");',
      "export const rr = require(name);",
      "export const none = require();",
      "export const tt = import(`./b.js`);",
      'foo("./b.js");',
      "export const local = 1;",
      "export { local as l2 };",
      'import got from "got";',
      'import "./nowhere.js";',
    ].join("\n"),
  });
  const told = importsOf(project, "src/t.ts").map(
    (one) => `${one.form} ${one.specifier ?? "(computed)"} ${one.target.kind}`,
  );

  it("each import, re-export, import = and call, in the order written, with its form and where it leads", () => {
    expect(told).toEqual([
      "static ./b.js project",
      "type ./b.js project",
      "type ./b.js project",
      "static ./b.js project",
      "static ./b.js project",
      "static ./b.js project",
      "static ./b.js project",
      "static ./b.js project",
      "type ./b.js project",
      "reexport ./b.js project",
      "type ./b.js project",
      "reexport ./b.js project",
      "reexport ./b.js project",
      "require ./b.js project",
      "type ./b.js project",
      "dynamic ./b.js project",
      "dynamic (computed) unresolved",
      "require ./b.js project",
      "require (computed) unresolved",
      "require (computed) unresolved",
      "dynamic ./b.js project",
      "static got package",
      "static ./nowhere.js unresolved",
    ]);
  });
  it("names the file each comes from", () => {
    expect(new Set(importsOf(project, "src/t.ts").map((one) => one.from))).toEqual(
      new Set(["src/t.ts"]),
    );
  });
  it("has none for a file that is not there", () => {
    expect(importsOf(project, "src/nope.ts")).toEqual([]);
  });
});

describe("reachableFiles and reachableImports", () => {
  const project = projectOf({
    "src/a.ts":
      'import "./b.js";\nimport type { T } from "./typed.js";\nexport const a = 1;\ndeclare const t: T;\nvoid t;',
    "src/b.ts": 'import "./c.js";\nimport "./a.js";\nimport "got";\n',
    "src/c.ts": "export const c = 1;\n",
    "src/typed.ts": 'import "./far.js";\nexport type T = number;\n',
    "src/far.ts": "export const far = 1;\n",
  });
  it("is the file itself first, then breadth-first in the order written, a cycle walked once", () => {
    expect(reachableFiles(project, "src/a.ts")).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(reachableFiles(project, "src/c.ts")).toEqual(["src/c.ts"]);
  });
  it("follows the imports erased at run time only when asked, and the files they reach", () => {
    expect(reachableFiles(project, "src/a.ts", { includeTypes: true })).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/typed.ts",
      "src/c.ts",
      "src/far.ts",
    ]);
    expect(reachableFiles(project, "src/a.ts", { includeTypes: false })).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
  });
  it("has the imports of every file reached, itself included, in that order", () => {
    expect(
      reachableImports(project, "src/a.ts").map((one) => `${one.from} ${one.specifier ?? ""}`),
    ).toEqual([
      "src/a.ts ./b.js",
      "src/a.ts ./typed.js",
      "src/b.ts ./c.js",
      "src/b.ts ./a.js",
      "src/b.ts got",
    ]);
  });
});
