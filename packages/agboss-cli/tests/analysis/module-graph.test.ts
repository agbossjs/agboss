import { describe, expect, it } from "vitest";
import {
  importsOf,
  packageOf,
  reachableFiles,
  reachableImports,
} from "../../src/analysis/module-graph.js";
import { projectOf } from "./project.js";

const project = projectOf({
  "src/tool.ts": [
    'import { Tool } from "@agboss/core";',
    'import { helper } from "./helper.js";',
    'import type { Shape } from "./shape.js";',
    'import { type Only } from "./only-types.js";',
    'import { readFileSync } from "node:fs";',
    'import { join } from "path";',
    'import { z } from "zod";',
    'import "./side.js";',
    'export * from "./barrel.js";',
    'export type { Shape } from "./shape.js";',
    'import missing from "./missing.js";',
    'export const lazy = () => import("./lazy.js");',
    "export const computed = (name: string) => import(name);",
    'export const req = () => require("./required.js");',
    "export const used = [Tool, helper, readFileSync, join, z, missing];",
  ].join("\n"),
  "src/helper.ts": 'import { deep } from "./deep.js";\nexport const helper = deep;\n',
  "src/deep.ts": 'import { helper } from "./helper.js";\nexport const deep = () => helper;\n',
  "src/shape.ts": 'import { far } from "./far.js";\nexport interface Shape { far: typeof far }\n',
  "src/far.ts": "export const far = 1;",
  "src/only-types.ts": "export interface Only {}",
  "src/side.ts": "export {};",
  "src/barrel.ts": 'export { a } from "./a.js";',
  "src/a.ts": "export const a = 1;",
  "src/lazy.ts": "export const lazy = 1;",
  "src/required.ts": "export const r = 1;",
});

describe("#997: the import graph tells where each import leads and in what form", () => {
  const edges = importsOf(project, "src/tool.ts");
  const of = (specifier: string | undefined) => edges.find((edge) => edge.specifier === specifier);

  it("tells the framework, a Node built-in, a package and a file of the project apart", () => {
    expect(of("@agboss/core")?.target).toEqual({ kind: "agboss", module: "@agboss/core" });
    expect(of("node:fs")?.target).toEqual({ kind: "builtin", module: "fs" });
    expect(of("path")?.target).toEqual({ kind: "builtin", module: "path" });
    expect(of("zod")?.target).toEqual({ kind: "package", module: "zod" });
    expect(of("./helper.js")?.target).toEqual({ kind: "project", path: "src/helper.ts" });
    expect(of("./missing.js")?.target).toEqual({ kind: "unresolved" });
  });

  it("tells how each is brought in: a type is erased, a re-export, a dynamic import, a require", () => {
    expect(of("./helper.js")?.form).toBe("static");
    expect(of("./side.js")?.form).toBe("static");
    expect(of("./shape.js")?.form).toBe("type");
    expect(of("./only-types.js")?.form).toBe("type");
    expect(of("./barrel.js")?.form).toBe("reexport");
    expect(of("./lazy.js")?.form).toBe("dynamic");
    expect(of("./required.js")?.form).toBe("require");
  });

  it("a dynamic import with a computed argument has no specifier and leads nowhere known", () => {
    const computed = edges.find((edge) => edge.form === "dynamic" && edge.specifier === undefined);

    expect(computed?.target).toEqual({ kind: "unresolved" });
  });

  it("a package's subpath names the package; a scope is part of the name", () => {
    expect(packageOf("lodash/fp")).toBe("lodash");
    expect(packageOf("@scope/name/deep/path")).toBe("@scope/name");
    expect(packageOf("@scope")).toBe("@scope");
  });

  it("a file the project does not have has no imports", () => {
    expect(importsOf(project, "src/nope.ts")).toEqual([]);
  });
});

describe("#997: what a file reaches is the transitive closure over the project's own files", () => {
  it("walks run-time imports breadth-first, itself first, a cycle once, and not the erased ones", () => {
    expect(reachableFiles(project, "src/tool.ts")).toEqual([
      "src/tool.ts",
      "src/helper.ts",
      "src/side.ts",
      "src/barrel.ts",
      "src/lazy.ts",
      "src/required.ts",
      "src/deep.ts",
      "src/a.ts",
    ]);
  });

  it("walks the type imports too when asked", () => {
    const files = reachableFiles(project, "src/tool.ts", { includeTypes: true });

    expect(files).toContain("src/shape.ts");
    expect(files).toContain("src/far.ts");
    expect(files).toContain("src/only-types.ts");
  });

  it("the imports of everything reached: a package imported by a helper is the file's", () => {
    const helperProject = projectOf({
      "a.ts": 'import { b } from "./b.js"; export const a = b;',
      "b.ts": 'import got from "got"; export const b = got;',
    });

    expect(reachableImports(helperProject, "a.ts").map((edge) => edge.target)).toContainEqual({
      kind: "package",
      module: "got",
    });
  });
});
