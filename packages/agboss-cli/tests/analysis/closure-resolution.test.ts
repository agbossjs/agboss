import { describe, expect, it } from "vitest";
import type { ImportTarget, ModuleEdge } from "../../src/analysis/module-graph.js";
import { scopeConcern, specifierConcern } from "../../src/analysis/resolution.js";
import type { SourceProject } from "../../src/analysis/source-project.js";
import { projectOf } from "./project.js";

/**
 * #1467: where the compiler's resolution and the runtime's may differ — a package.json beside a file, an `imports` map with a
 * condition one of them may not match, a bare specifier that lands in the project, a JavaScript file beside the TypeScript, a URL.
 * Each check, each of its conditions and its words, on edges written by hand.
 */

const edge = (specifier: string | undefined, target: ImportTarget): ModuleEdge => ({
  from: "src/a.ts",
  specifier,
  form: "static",
  target,
});
const PROJECT: ImportTarget = { kind: "project", path: "src/b.ts" };
const UNRESOLVED: ImportTarget = { kind: "unresolved" };
const PACKAGE: ImportTarget = { kind: "package", module: "pkg" };

const projectWith = (files: Record<string, string> = {}): SourceProject =>
  projectOf({ "src/a.ts": "export const a = 1;", "src/b.ts": "export const b = 1;", ...files });

describe("a URL", () => {
  const project = projectWith();
  it.each(["https://example.com/a.js", "file:///a.ts", "data:text/javascript,1", "HTTP://X/a"])(
    "%s is not a file of the project",
    (specifier) => {
      expect(specifierConcern(project, edge(specifier, UNRESOLVED))).toBe(
        `${specifier} is a URL: it is not a file of the project`,
      );
    },
  );
  it.each(["node:fs", "pkg/a:b", "./a:b", "1a:b", "pkg"])("%s is none", (specifier) => {
    expect(specifierConcern(project, edge(specifier, PACKAGE))).toBeUndefined();
  });
});

describe("a path that resolves to nothing of the project", () => {
  const project = projectWith();
  it("is a JavaScript file or a file outside the root, for a relative and for an absolute path", () => {
    for (const specifier of ["./x.js", "../x.js", "/abs/x.js"])
      expect(specifierConcern(project, edge(specifier, UNRESOLVED))).toBe(
        `${specifier} is not a TypeScript file of the project (a JavaScript file, a file outside the project's root): its code is not digested`,
      );
  });
  it("is nothing for a specifier that is no path, nor for a path that resolves", () => {
    expect(specifierConcern(project, edge("pkg", UNRESOLVED))).toBeUndefined();
    expect(specifierConcern(project, edge("./b.js", PROJECT))).toBeUndefined();
  });
});

describe("a specifier of an imports map", () => {
  const MAPPED =
    "#internal is resolved through an imports map the runtime may read with other conditions than the compiler";
  const concernOf = (manifest: string | undefined): string | undefined =>
    specifierConcern(
      projectWith(manifest === undefined ? {} : { "package.json": manifest }),
      edge("#internal", PROJECT),
    );

  it("is told when a condition of the map is none of the shared ones, at any depth", () => {
    expect(concernOf('{"imports":{"#internal":{"types":"./a.ts","default":"./b.ts"}}}')).toBe(
      MAPPED,
    );
    expect(concernOf('{"imports":{"#internal":{"node":{"browser":"./a.ts"}}}}')).toBe(MAPPED);
    expect(concernOf('{"imports":{"#internal":{"custom":"./a.ts"}}}')).toBe(MAPPED);
  });
  it("is told when the package.json cannot be read as JSON", () => {
    expect(concernOf("{ not json")).toBe(MAPPED);
  });
  it.each([
    ["no package.json", undefined],
    ["a package.json with no imports", '{"name":"x"}'],
    ["a package.json that is null", "null"],
    ["a plain map", '{"imports":{"#internal":"./a.ts"}}'],
    ["a map of nothing", '{"imports":{"#internal":null}}'],
    [
      "a map of the shared conditions",
      '{"imports":{"#internal":{"default":"./a.ts","import":"./b.ts","node":"./c.ts","require":"./d.ts"}}}',
    ],
    [
      "a map whose conditions have paths",
      '{"imports":{"#internal":{"default":{"./sub":"./a.ts"}}}}',
    ],
    ["imports that is a text", '{"imports":"x"}'],
  ])("is none for %s", (_name, manifest) => {
    expect(concernOf(manifest)).toBeUndefined();
  });
  it("is none for a specifier that does not start with #", () => {
    const project = projectWith({ "package.json": "{ not json" });
    expect(specifierConcern(project, edge("./b.js", PROJECT))).toBeUndefined();
  });
});

describe("a bare specifier that lands in the project", () => {
  const project = projectWith();
  it("is told, and says where the runtime looks", () => {
    expect(specifierConcern(project, edge("src/b", PROJECT))).toBe(
      "src/b is not a path but lands in the project's own source: the runtime resolves it from node_modules or an exports map",
    );
  });
  it("is none for a path, an imports map's name, or a specifier that lands elsewhere", () => {
    expect(specifierConcern(project, edge("./b.js", PROJECT))).toBeUndefined();
    expect(specifierConcern(project, edge("/b.js", PROJECT))).toBeUndefined();
    expect(specifierConcern(project, edge("#b", PROJECT))).toBeUndefined();
    expect(specifierConcern(project, edge("pkg", PACKAGE))).toBeUndefined();
  });
});

describe("a JavaScript file that stands beside the TypeScript source", () => {
  const project = projectWith({
    "src/c.ts": "export const c = 1;",
    "src/c.js": "exports.c = 2;",
    "src/c.mjs": "export const c = 3;",
    "src/c.cjs": "exports.c = 4;",
    "src/c.jsx": "export const c = 5;",
    "src/c.js.map": "{}",
    "src/#c.js": "exports.c = 6;",
    "src/lonely.d.ts": "export {};",
  });
  const target: ImportTarget = { kind: "project", path: "src/c.ts" };
  it.each(["./c.js", "./c.mjs", "./c.cjs", "./c.jsx"])("%s is told", (specifier) => {
    expect(specifierConcern(project, edge(specifier, target))).toBe(
      `${specifier} names a JavaScript file that stands beside the TypeScript source it resolves to`,
    );
  });
  it.each([
    ["a file that is not there", "./missing.js", target],
    ["the very file the target is", "./c.ts", target],
    ["a name that only has .js inside", "./c.js.map", target],
    ["a name that ends in .json", "./c.json", target],
    ["a name of an imports map", "#c.js", target],
    ["a target that is not in the project", "./c.js", PACKAGE],
    ["a TypeScript specifier", "./c.mts", target],
  ])("is none for %s", (_name, specifier, edgeTarget) => {
    expect(specifierConcern(project, edge(specifier, edgeTarget))).toBeUndefined();
  });
  it("is none for an edge with no specifier", () => {
    expect(specifierConcern(project, edge(undefined, target))).toBeUndefined();
  });
  it("is the first concern an edge has, in the order of the checks", () => {
    expect(specifierConcern(project, edge("https://x/c.js", UNRESOLVED))).toContain("is a URL");
  });
});

describe("a package.json of its own beside a file", () => {
  const project = projectWith({
    "sub/package.json": "{}",
    "sub/a.ts": "export const a = 1;",
    "sub/deep/more/a.ts": "export const a = 1;",
    "package.json": "{}",
    "plain/a.ts": "export const a = 1;",
  });
  const MESSAGE =
    "a package.json of its own scopes this file: the compiler and the runtime read its imports and exports differently";
  it("scopes a file under it, at any depth, never one of the project's root", () => {
    expect(scopeConcern(project, "sub/a.ts")).toBe(MESSAGE);
    expect(scopeConcern(project, "sub/deep/more/a.ts")).toBe(MESSAGE);
    expect(scopeConcern(project, "plain/a.ts")).toBeUndefined();
    expect(scopeConcern(project, "src/a.ts")).toBeUndefined();
  });
});
