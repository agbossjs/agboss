import ts from "typescript";
import { describe, expect, it } from "vitest";
import { aliasChainFiles, starPathFiles } from "../../src/analysis/closure-barrels.js";
import { present } from "../../src/analysis/present.js";
import {
  aliasDeclarationOf,
  externalLine,
  externalLinesOf,
  importedNameOf,
  isRequireCall,
  isSideEffectImport,
} from "../../src/analysis/closure-imports.js";
import type { SourceProject } from "../../src/analysis/source-project.js";
import { projectOf, defined } from "./project.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/**
 * #1467, decision 80 of #1453: the small parts of the closure's walk, one by one — what an import alias takes from which module,
 * the external line it makes, the files an alias chain and an `export *` path pass through.
 */

const fileOf = (project: SourceProject, path: string): ts.SourceFile => {
  const file = project.sourceFile(path);
  if (file === undefined) throw new Error(`no file ${path}`);
  return file;
};
const pathsOf = (project: SourceProject, files: readonly ts.SourceFile[]): string[] =>
  files.map((file) => project.pathOf(file) ?? "?");

/** The alias a file brings in under `name`: an import's local name. */
const importIn = (project: SourceProject, path: string, name: string): ts.Symbol => {
  const found = project.checker
    .getSymbolsInScope(fileOf(project, path), ts.SymbolFlags.Alias)
    .find((one) => one.name === name);
  if (found === undefined) throw new Error(`no import ${name} in ${path}`);
  return found;
};

/** The export a module has under `name`: an `export … from`'s alias. */
const exportIn = (project: SourceProject, path: string, name: string): ts.Symbol => {
  const module = project.checker.getSymbolAtLocation(fileOf(project, path));
  const found = project.checker
    .getExportsOfModule(defined(module))
    .find((one) => one.name === name);
  if (found === undefined) throw new Error(`no export ${name} in ${path}`);
  return found;
};

const declarationOf = (symbol: ts.Symbol): ts.Declaration => {
  const [first] = symbol.declarations ?? [];
  if (first === undefined) throw new Error(`no declaration of ${symbol.name}`);
  return first;
};

describe("importedNameOf: the module and the name one alias takes", () => {
  const project = projectOf({
    "src/a.ts": [
      'import { x } from "m1";',
      'import { y as z } from "m2";',
      'import { "str-name" as quoted } from "m2b";',
      'import def from "m3";',
      'import * as ns from "m4";',
      'import eq = require("m5");',
      'export { x2 } from "m6";',
      'export { w as v } from "m7";',
      'export * as nsx from "m8";',
      'export { "a-b" as c } from "m9";',
      'export { "d-e" as "f-g" } from "m10";',
      "const local = 1;",
      "export { local };",
      "namespace Ns { export const inner = 1; }",
      "import entity = Ns.inner;",
      "import { t } from `./template.js`;",
      "import { u } from 123;",
      "import { s } from some;",
      "export { local as renamed };",
      "export { x, z, quoted, def, ns, eq, entity, t, u, s };",
    ].join("\n"),
  });
  const declarations = (name: string) => declarationOf(importIn(project, "src/a.ts", name));
  const exported = (name: string) => declarationOf(exportIn(project, "src/a.ts", name));

  it.each([
    ["a named import", () => declarations("x"), { specifier: "m1", name: "x" }],
    [
      "a renamed import takes the name it imports",
      () => declarations("z"),
      { specifier: "m2", name: "y" },
    ],
    ["a string-named import", () => declarations("quoted"), { specifier: "m2b", name: "str-name" }],
    ["a default import", () => declarations("def"), { specifier: "m3", name: "default" }],
    ["a namespace import", () => declarations("ns"), { specifier: "m4", name: "*" }],
    ["an import = require()", () => declarations("eq"), { specifier: "m5", name: "=" }],
    ["a re-exported name", () => exported("x2"), { specifier: "m6", name: "x2" }],
    ["a re-exported name under another", () => exported("v"), { specifier: "m7", name: "w" }],
    ["a namespace re-export", () => exported("nsx"), { specifier: "m8", name: "*" }],
    ["a string-named re-export", () => exported("c"), { specifier: "m9", name: "a-b" }],
    [
      "a string re-exported under a string",
      () => exported("f-g"),
      { specifier: "m10", name: "d-e" },
    ],
  ])("%s", (_name, declaration, expected) => {
    expect(importedNameOf(declaration())).toEqual(expected);
  });

  it.each([
    [
      "a variable",
      () =>
        declarationOf(
          defined(
            project.checker
              .getSymbolsInScope(fileOf(project, "src/a.ts"), ts.SymbolFlags.Variable)
              .find((one) => one.name === "local"),
          ),
        ),
    ],
    ["an export of a local", () => exported("renamed")],
    ["an import = of an entity", () => declarations("entity")],
    ["an import from a template literal", () => declarations("t")],
    ["an import from a number", () => declarations("u")],
    ["an import from an identifier", () => declarations("s")],
  ])("%s is no import of a module", (_name, declaration) => {
    expect(importedNameOf(declaration())).toBeUndefined();
  });
});

describe("externalLine: the line a module outside the project makes", () => {
  const project = projectOf({
    "src/a.ts": 'export const a = 1;\nimport "./b.js";\n',
    "src/b.ts": "export const b = 1;\n",
  });
  const from = fileOf(project, "src/a.ts");
  it("is the built-in's name without its prefix", () => {
    expect(externalLine(project, from, "node:fs", "readFileSync")).toBe("fs#readFileSync");
    expect(externalLine(project, from, "path", "join")).toBe("path#join");
  });
  it("is a package's specifier as written, a backslash read as a slash", () => {
    expect(externalLine(project, from, "got", "default")).toBe("got#default");
    expect(externalLine(project, from, "@scope/pkg/sub", "x")).toBe("@scope/pkg/sub#x");
    expect(externalLine(project, from, "pkg\\sub", "x")).toBe("pkg/sub#x");
  });
  it("is none for a file of the project", () => {
    expect(externalLine(project, from, "./b.js", "b")).toBeUndefined();
  });
});

describe("externalLinesOf: every alias on the way to what is finally named", () => {
  const project = projectOf({
    "src/main.ts": [
      'import { fmt } from "./barrel.js";',
      'import { mid } from "./barrel.js";',
      'import { readFile as rf } from "node:fs/promises";',
      'import { local } from "./real.js";',
      "export const used = [fmt, mid, rf, local];",
    ].join("\n"),
    "src/barrel.ts": 'export { fmt } from "pkg";\nexport { mid } from "./second.js";\n',
    "src/second.ts": 'export { mid } from "other-pkg";\n',
    "src/real.ts": "export const local = 1;\n",
  });
  it("follows a re-export of a package", () => {
    expect(externalLinesOf(project, importIn(project, "src/main.ts", "fmt"))).toEqual(["pkg#fmt"]);
  });
  it("follows a chain of barrels to the package at its end", () => {
    expect(externalLinesOf(project, importIn(project, "src/main.ts", "mid"))).toEqual([
      "other-pkg#mid",
    ]);
  });
  it("names the module's own name for a built-in import", () => {
    expect(externalLinesOf(project, importIn(project, "src/main.ts", "rf"))).toEqual([
      "fs/promises#readFile",
    ]);
  });
  it("is empty for an import of a file of the project and for a name that is no alias", () => {
    expect(externalLinesOf(project, importIn(project, "src/main.ts", "local"))).toEqual([]);
    const own = defined(
      project.checker
        .getSymbolsInScope(fileOf(project, "src/main.ts"), ts.SymbolFlags.Variable)
        .find((one) => one.name === "used"),
    );
    expect(externalLinesOf(project, own)).toEqual([]);
  });
});

describe("aliasChainFiles: the files the aliases of a chain are in", () => {
  const project = projectOf({
    "src/main.ts": [
      'import { x } from "./barrel.js";',
      'import { p } from "pkg";',
      'import { l } from "./real.js";',
      "export const used = [x, p, l];",
    ].join("\n"),
    "src/barrel.ts": 'export { x } from "./real.js";\n',
    "src/real.ts": "export const x = 1;\nexport const l = 2;\n",
  });
  it("is each alias's file and the module it names, in order", () => {
    expect(
      pathsOf(project, aliasChainFiles(project, importIn(project, "src/main.ts", "x"))),
    ).toEqual(["src/main.ts", "src/barrel.ts", "src/barrel.ts", "src/real.ts"]);
  });
  it("leaves a package out, a file of the project in", () => {
    expect(
      pathsOf(project, aliasChainFiles(project, importIn(project, "src/main.ts", "p"))),
    ).toEqual(["src/main.ts"]);
    expect(
      pathsOf(project, aliasChainFiles(project, importIn(project, "src/main.ts", "l"))),
    ).toEqual(["src/main.ts", "src/real.ts"]);
  });
  it("ends at a symbol that is no alias, and on a chain that is a cycle", () => {
    const own = defined(
      project.checker
        .getSymbolsInScope(fileOf(project, "src/main.ts"), ts.SymbolFlags.Variable)
        .find((one) => one.name === "used"),
    );
    expect(aliasChainFiles(project, own)).toEqual([]);
    const cycle = projectOf({
      "src/a.ts": 'export { v } from "./b.js";\n',
      "src/b.ts": 'export { v } from "./a.js";\n',
      "src/main.ts": 'import { v } from "./a.js";\nexport const used = v;\n',
    });
    expect(
      pathsOf(cycle, aliasChainFiles(cycle, importIn(cycle, "src/main.ts", "v"))).length,
    ).toBeGreaterThan(0);
  });
});

describe("an alias chain that goes round", () => {
  const project = projectOf({
    "src/a.ts": 'export { v } from "./b.js";\n',
    "src/b.ts": 'export { v } from "./a.js";\n',
    "src/main.ts": 'import { v } from "./a.js";\nexport const used = v;\n',
  });
  it("ends: the lines of an external alias, once each, and no more than the files of the cycle", () => {
    const alias = importIn(project, "src/main.ts", "v");
    expect(externalLinesOf(project, alias)).toEqual([]);
    expect(pathsOf(project, aliasChainFiles(project, alias)).length).toBeLessThanOrEqual(8);
  });
});

describe("a default export of a name", () => {
  const project = projectOf({
    "src/main.ts": 'import def from "./d.js";\nexport const used = def;\n',
    "src/d.ts": "const v = 1;\nexport default v;\n",
  });
  it("is an alias that no import made: the chain goes through its file and ends there", () => {
    expect(
      pathsOf(project, aliasChainFiles(project, importIn(project, "src/main.ts", "def"))),
    ).toEqual(["src/main.ts", "src/d.ts", "src/d.ts"]);
    expect(externalLinesOf(project, importIn(project, "src/main.ts", "def"))).toEqual([]);
  });
});

describe("starPathFiles: the files of `export *` paths that lead to a target", () => {
  const project = projectOf({
    "src/a.ts": [
      'export * from "./b.js";',
      'export * from "./c.js";',
      'export { z } from "./d.js";',
      'export * from "pkg";',
      "export { local };",
      "const local = 1;",
      "export * from `./other.js`;",
    ].join("\n"),
    "src/b.ts": 'export * from "./target.js";\n',
    "src/c.ts": 'export * from "./other.js";\n',
    "src/d.ts": "export const z = 1;\n",
    "src/other.ts": "export const o = 1;\n",
    "src/target.ts": "export const t = 1;\n",
    "src/loop-a.ts": 'export * from "./loop-b.js";\n',
    "src/loop-b.ts": 'export * from "./loop-a.js";\nexport * from "./target.js";\n',
  });
  const through = (start: string, ...targets: string[]) =>
    pathsOf(
      project,
      starPathFiles(
        project,
        fileOf(project, start),
        new Set(targets.map((one) => fileOf(project, one))),
      ),
    );

  it("is the files that lead there, the deepest first, the start last", () => {
    expect(through("src/a.ts", "src/target.ts")).toEqual(["src/b.ts", "src/a.ts"]);
  });
  it("is every path to any of several targets", () => {
    expect(through("src/a.ts", "src/target.ts", "src/other.ts")).toEqual([
      "src/b.ts",
      "src/c.ts",
      "src/a.ts",
    ]);
  });
  it("is empty where the start is the target and where nothing leads there", () => {
    expect(through("src/target.ts", "src/target.ts")).toEqual([]);
    expect(through("src/d.ts", "src/target.ts")).toEqual([]);
    expect(through("src/c.ts", "src/target.ts")).toEqual([]);
  });
  it("a file two paths pass through is a way to the target for both", () => {
    const diamond = projectOf({
      "src/top.ts": 'export * from "./left.js";\nexport * from "./right.js";\n',
      "src/left.ts": 'export * from "./middle.js";\n',
      "src/right.ts": 'export * from "./middle.js";\n',
      "src/middle.ts": 'export * from "./target.js";\n',
      "src/target.ts": "export const t = 1;\n",
      "src/template.ts": "export * from `./target.js`;\n",
    });
    const starts = (start: string) =>
      pathsOf(
        diamond,
        starPathFiles(diamond, fileOf(diamond, start), new Set([fileOf(diamond, "src/target.ts")])),
      );
    expect(starts("src/top.ts")).toEqual([
      "src/middle.ts",
      "src/left.ts",
      "src/right.ts",
      "src/top.ts",
    ]);
    expect(starts("src/template.ts")).toEqual([]);
  });
  it("a file that only leads back to a file being walked leads nowhere", () => {
    const loop = projectOf({
      "src/a.ts": 'export * from "./b.js";\nexport * from "./target.js";\n',
      "src/b.ts": 'export * from "./a.js";\n',
      "src/target.ts": "export const t = 1;\n",
    });
    expect(
      pathsOf(
        loop,
        starPathFiles(loop, fileOf(loop, "src/a.ts"), new Set([fileOf(loop, "src/target.ts")])),
      ),
    ).toEqual(["src/a.ts"]);
  });
  it("walks a cycle once", () => {
    expect(through("src/loop-a.ts", "src/target.ts")).toEqual(["src/loop-b.ts", "src/loop-a.ts"]);
  });
  it("reads only the string of an `export … from`", () => {
    expect(through("src/a.ts", "src/other.ts")).toEqual(["src/c.ts", "src/a.ts"]);
  });
});

describe("the two shapes of a statement that loads a module", () => {
  const file = (text: string): ts.SourceFile =>
    ts.createSourceFile("a.ts", text, ts.ScriptTarget.ES2022, true);
  it("a require call is a call of the identifier require", () => {
    const calls = (text: string): ts.Node[] => {
      const found: ts.Node[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) found.push(node);
        ts.forEachChild(node, visit);
      };
      visit(file(text));
      return found;
    };
    expect(calls('require("a");').map(isRequireCall)).toEqual([true]);
    expect(calls('load("a");').map(isRequireCall)).toEqual([false]);
    expect(calls('a.require("a");').map(isRequireCall)).toEqual([false]);
    expect(isRequireCall(file("require;"))).toBe(false);
  });
  it("a bare import has no clause", () => {
    const [bare, named, other] = file(
      'import "a";\nimport { b } from "b";\nconst c = 1;',
    ).statements;
    expect(isSideEffectImport(defined(bare))).toBe(true);
    expect(isSideEffectImport(defined(named))).toBe(false);
    expect(isSideEffectImport(defined(other))).toBe(false);
  });
});

describe("present and aliasDeclarationOf", () => {
  it("present is a value that is there, an error with its own words for one that is not", () => {
    expect(present(1)).toBe(1);
    expect(present(null)).toBeNull();
    expect(present("")).toBe("");
    expect(() => {
      present(undefined);
    }).toThrow(new Error("a value the analysis relies on is missing"));
  });

  it("an alias is made by its first declaration; a symbol with none is no alias", () => {
    const project = projectOf({
      "src/a.ts": 'import { x } from "./b.js";\nexport const a = x;\n',
      "src/b.ts": "export const x = 1;\n",
    });
    const alias = importIn(project, "src/a.ts", "x");
    expect(aliasDeclarationOf(alias)).toBe(alias.declarations?.[0]);
    expect(() => aliasDeclarationOf(asFixture<ts.Symbol>({ declarations: [] }))).toThrow(
      "a value the analysis relies on is missing",
    );
    expect(() => aliasDeclarationOf({} as ts.Symbol)).toThrow(
      "a value the analysis relies on is missing",
    );
  });
});
