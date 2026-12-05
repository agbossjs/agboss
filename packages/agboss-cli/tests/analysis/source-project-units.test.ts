import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  fromRoot,
  isOutside,
  openSourceProject,
  reachedSpecifiers,
  SourceConfigError,
} from "../../src/analysis/source-project.js";

/**
 * #997, #1460: how a project is opened — which files it starts from, what compiler options it has, which file is its own, how a
 * source is read — each rule on a folder built for it.
 */

const folder = (files: Readonly<Record<string, string>>): string => {
  const base = mkdtempSync(join(tmpdir(), "agboss-997-units-"));
  const root = join(base, "root");
  mkdirSync(root);
  for (const [path, text] of Object.entries(files)) {
    const full = path.startsWith("../") ? join(base, path.slice(3)) : join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
};

describe("a project with no tsconfig starts from its own TypeScript sources", () => {
  const root = folder({
    "src/a.ts": "export const a = 1;",
    "src/b.tsx": "export const b = 1;",
    "src/deep/er/c.ts": "export const c = 1;",
    "d.ts": "export const d = 1;",
    "src/types.d.ts": "export declare const t: number;",
    "src/m.mts": "export const m = 1;",
    "src/c.cts": "export const c = 1;",
    "src/notes.ts.txt": "not a source",
    "src/notes.tsx.md": "not a source",
    "src/readme.md": "not a source",
    "dist/out.ts": "export const o = 1;",
    "distx/k.ts": "export const k = 1;",
    "lib./l.ts": "export const l = 1;",
    "node_modules/dep/x.ts": "export const x = 1;",
    ".hidden/h.ts": "export const h = 1;",
    ".dot.ts": "export const dot = 1;",
  });
  const project = openSourceProject({ root });

  it("starts from them and from nothing else, down every folder but node_modules, dist and the ones that start with a dot", () => {
    expect(
      project.program
        .getRootFileNames()
        .map((one) => one.slice(root.length + 1))
        .sort(),
    ).toEqual(["d.ts", "distx/k.ts", "lib./l.ts", "src/a.ts", "src/b.tsx", "src/deep/er/c.ts"]);
  });

  it("reads them as the framework's own sources are: decorators, modules of Node, no emit, no libraries' types", () => {
    expect(project.options).toMatchObject({
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      experimentalDecorators: true,
      skipLibCheck: true,
      noEmit: true,
      types: [],
    });
  });
});

describe("the tsconfig a project names, or has", () => {
  it("is read, with no emit whatever it says", () => {
    const root = folder({
      "a.ts": "export const a = 1;",
      "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: false, target: "ES2020" } }),
    });
    expect(openSourceProject({ root }).options).toMatchObject({
      noEmit: true,
      target: ts.ScriptTarget.ES2020,
    });
  });

  it.each([
    ["one that is not there", "missing.json"],
    ["one that is no JSON", "broken.json"],
  ])("%s reads as an empty one: no options of its own, the files under it", (_name, tsconfig) => {
    const root = folder({ "a.ts": "export const a = 1;", "broken.json": "{ nope" });
    const project = openSourceProject({ root, tsconfig });
    expect(project.options.experimentalDecorators).toBeUndefined();
    expect(project.options.noEmit).toBe(true);
    expect(project.files).toEqual(["a.ts"]);
  });

  it("is found in the project's root", () => {
    const root = folder({
      "a.ts": "export const a = 1;",
      "other.ts": "export const o = 1;",
      "tsconfig.json": JSON.stringify({
        files: ["a.ts"],
        compilerOptions: { experimentalDecorators: false },
      }),
    });
    const project = openSourceProject({ root });
    expect(project.files).toEqual(["a.ts"]);
    expect(project.options.experimentalDecorators).toBe(false);
  });
});

describe("which files are the project's own", () => {
  const root = folder({
    "tsconfig.json": JSON.stringify({
      compilerOptions: { allowJs: true, checkJs: false, noEmit: true, maxNodeModuleJsDepth: 2 },
    }),
    "a.ts": [
      'import "./ok.js";',
      'import "../outside/out.js";',
      'import "./node_modules/vendored/index.js";',
      'import "workspace-pkg";',
      "export const a = 1;",
    ].join("\n"),
    "ok.js": "export const ok = 1;",
    "../outside/out.js": "export const out = 1;",
    "node_modules/vendored/index.js": "export const v = 1;",
    "packages/ws/index.js": "exports.ws = 1;",
    "packages/ws/package.json": '{"name":"workspace-pkg","main":"index.js"}',
  });
  symlinkSync(join(root, "packages/ws"), join(root, "node_modules", "workspace-pkg"));
  const project = openSourceProject({
    root,
    files: ["a.ts"],
  });

  it("is what is inside the root, not under a node_modules, not a declaration, not a package of the workspace", () => {
    expect(project.files).toEqual(["a.ts", "ok.js"]);
  });
  it("a file the program reads from outside, and a workspace package it reads, are in the program and not the project", () => {
    const names = project.program.getSourceFiles().map((one) => one.fileName);
    expect(names.some((one) => one.endsWith("/outside/out.js"))).toBe(true);
    expect(names.some((one) => one.endsWith("/packages/ws/index.js"))).toBe(true);
    expect(names.some((one) => one.includes("vendored"))).toBe(true);
  });
});

describe("the files of a project are sorted whatever order it starts from", () => {
  it("by path", () => {
    const root = folder({
      "z.ts": "export const z = 1;",
      "a.ts": "export const a = 1;",
      "m/b.ts": "export const b = 1;",
    });
    expect(openSourceProject({ root, files: ["z.ts", "m/b.ts", "a.ts"] }).files).toEqual([
      "a.ts",
      "m/b.ts",
      "z.ts",
    ]);
  });
});

describe("fromRoot: the POSIX path of a file from the root", () => {
  it("has a slash for every separator it is written with, backslashes of a name included", () => {
    expect(fromRoot("/p/root", "/p/root/src/a.ts")).toBe("src/a.ts");
    expect(fromRoot("/p/root", "/p/root/we\\ird/a.ts")).toBe("we/ird/a.ts");
    expect(fromRoot("/p/root", "/p/other/a.ts")).toBe("../other/a.ts");
  });
});

describe("isOutside: a POSIX path from the root", () => {
  it.each([
    ["src/a.ts", false],
    ["a.ts", false],
    ["..hidden/a.ts", true],
    ["../x.ts", true],
    ["/abs/x.ts", true],
    ["node_modules/x.ts", true],
    ["src/node_modules/x.ts", true],
    ["src/node_modules_extra/x.ts", false],
    ["src/my-node_modules/x.ts", false],
  ])("%s is outside: %s", (path, expected) => {
    expect(isOutside(path)).toBe(expected);
  });
});

describe("the host that reads a source", () => {
  const root = folder({
    "src/a.ts": "export const a = 1;",
    "src/a.tsx": "export const t = 1;",
    "../outside/x.ts": "export const x = 1;",
    "../outside/m.mts": "export const x = 1;",
    "../outside/c.cts": "export const x = 1;",
    "../outside/x.tsx": "export const x = 1;",
    "../outside/x.d.ts": "export declare const x: number;",
    "../outside/x.d.mts": "export declare const x: number;",
    "../outside/x.d.cts": "export declare const x: number;",
    "../outside/x.d.tsx": "export const x = 1;",
    "../outside/x.js": "export const x = 1;",
    "../outside/x.ts.map": "{}",
    "../outside/x.tsx.bak": "export const x = 1;",
    "../outside/x.json": "{}",
    "node_modules/dep/x.ts": "export const x = 1;",
    "a\\node_modules/y.ts": "export const y = 1;",
    "src/we\\ird.ts": "export const w = 1;",
  });
  const project = openSourceProject({ root, files: ["src/a.ts"] });
  const host = project.host as ts.CompilerHost;
  const read = (path: string) =>
    host.getSourceFile(path.startsWith("/") ? path : join(root, path), ts.ScriptTarget.ES2022);
  const outside = (name: string): string => join(root, "..", "outside", name);

  it.each(["src/a.ts", "src/a.tsx", "src/we\\ird.ts"])(
    "%s, a source of the project, is parsed",
    (name) => {
      expect(read(name)?.text).toContain("export const");
    },
  );
  it.each(["x.ts", "m.mts", "c.cts", "x.tsx", "x.d.tsx"])(
    "%s outside the root is not parsed",
    (name) => {
      expect(read(outside(name))).toBeUndefined();
    },
  );
  it.each(["node_modules/dep/x.ts", "a\\node_modules/y.ts"])(
    "%s under a node_modules is not parsed",
    (name) => {
      expect(read(name)).toBeUndefined();
    },
  );
  it.each(["x.d.ts", "x.d.mts", "x.d.cts", "x.js", "x.json", "x.ts.map", "x.tsx.bak"])(
    "%s outside the root is read: a declaration, or no TypeScript",
    (name) => {
      expect(read(outside(name))).toBeDefined();
    },
  );
  it("a file that cannot be read says so to the compiler, and to nobody that asks for none", () => {
    const told: string[] = [];
    expect(
      host.getSourceFile(join(root, "src/none.ts"), ts.ScriptTarget.ES2022, (message) =>
        told.push(message),
      ),
    ).toBeUndefined();
    expect(told).toEqual([`cannot read ${join(root, "src/none.ts")}`]);
    expect(host.getSourceFile(join(root, "src/none.ts"), ts.ScriptTarget.ES2022)).toBeUndefined();
  });
  it("is the same file for the same text and the same language, another for another", () => {
    const options = (languageVersion: ts.ScriptTarget): ts.CreateSourceFileOptions => ({
      languageVersion,
      impliedNodeFormat: undefined,
      jsDocParsingMode: ts.JSDocParsingMode.ParseAll,
    });
    const at = (v: ts.ScriptTarget | ts.CreateSourceFileOptions) =>
      host.getSourceFile(join(root, "src/a.ts"), v);
    expect(at(ts.ScriptTarget.ES2022)).toBe(at(ts.ScriptTarget.ES2022));
    expect(at(ts.ScriptTarget.ES2022)).not.toBe(at(ts.ScriptTarget.ES2020));
    expect(at(options(ts.ScriptTarget.ES2022))).toBe(at(options(ts.ScriptTarget.ES2022)));
    expect(at(options(ts.ScriptTarget.ES2022))).not.toBe(at(options(ts.ScriptTarget.ES2020)));
    expect(at(options(ts.ScriptTarget.ES2022))).not.toBe(at(ts.ScriptTarget.ES2022));
  });
});

describe("a project opened with its tsconfig required fails closed, never guesses", () => {
  const OWN = '{ "compilerOptions": { "experimentalDecorators": false } }';
  const failureOf = (
    open: () => unknown,
  ): { failure: string; file: string; message: string; name: string } => {
    try {
      open();
    } catch (error) {
      if (error instanceof SourceConfigError)
        return {
          failure: error.failure,
          file: error.file,
          message: error.message,
          name: error.name,
        };
      throw error;
    }
    throw new Error("opened");
  };

  it("takes the project's own tsconfig as it is", () => {
    const root = folder({ "a.ts": "export const a = 1;", "tsconfig.json": OWN });
    const project = openSourceProject({ root, requireConfig: true });
    expect(project.options.experimentalDecorators).toBe(false);
    expect(project.options.noEmit).toBe(true);
    expect(project.files).toEqual(["a.ts"]);
  });

  it("takes the one it is named, from the root", () => {
    const root = folder({ "a.ts": "export const a = 1;", "tsconfig.app.json": OWN });
    expect(
      openSourceProject({ root, tsconfig: "tsconfig.app.json", requireConfig: true }).options
        .experimentalDecorators,
    ).toBe(false);
  });

  it.each([
    ["is not there", { "a.ts": "export const a = 1;" }, "missing", "tsconfig.json is not there"],
    [
      "is above the root, not in it",
      { "../tsconfig.json": OWN, "a.ts": "export const a = 1;" },
      "missing",
      "tsconfig.json is not there",
    ],
    ["is a folder", null, "missing", "tsconfig.json is not there"],
  ])("a tsconfig that %s is refused as missing", (_name, files, failure, message) => {
    const root = folder(files ?? { "a.ts": "export const a = 1;" });
    if (files === null) mkdirSync(join(root, "tsconfig.json"));
    expect(failureOf(() => openSourceProject({ root, requireConfig: true }))).toEqual({
      failure,
      file: "tsconfig.json",
      message,
      name: "SourceConfigError",
    });
  });

  it.each([
    ["is no JSON", "{ nope"],
    ["holds an option that does not hold", '{ "compilerOptions": { "target": "ES9000" } }'],
    ["extends a file that is not there", '{ "extends": "./base.json" }'],
    ["has a file list of the wrong kind", '{ "files": "a.ts" }'],
  ])("a tsconfig that %s is refused as invalid, by any way in", (_name, text) => {
    const root = folder({ "a.ts": "export const a = 1;", "tsconfig.json": text });
    const opened = failureOf(() => openSourceProject({ root, requireConfig: true }));
    expect(opened).toMatchObject({ failure: "invalid", file: "tsconfig.json" });
    expect(opened.message).toMatch(/\S/);
    expect(
      failureOf(() => reachedSpecifiers({ root, files: ["a.ts"], requireConfig: true })).failure,
    ).toBe("invalid");
  });

  it("a tsconfig that cannot be read is refused as unreadable", () => {
    const root = folder({ "a.ts": "export const a = 1;", "tsconfig.json": OWN });
    chmodSync(join(root, "tsconfig.json"), 0o000);
    try {
      if (process.getuid?.() === 0) return;
      expect(failureOf(() => openSourceProject({ root, requireConfig: true }))).toEqual({
        failure: "unreadable",
        file: "tsconfig.json",
        message: "tsconfig.json cannot be read",
        name: "SourceConfigError",
      });
    } finally {
      chmodSync(join(root, "tsconfig.json"), 0o644);
    }
  });

  it("a config with no root file found is no failure: the files are given", () => {
    const root = folder({ "a.ts": "export const a = 1;", "tsconfig.json": '{ "files": [] }' });
    expect(openSourceProject({ root, files: ["a.ts"], requireConfig: true }).files).toEqual([
      "a.ts",
    ]);
  });
});
