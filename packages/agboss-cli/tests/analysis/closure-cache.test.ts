import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aliasChainFiles, starPathFiles } from "../../src/analysis/closure-barrels.js";
import {
  isPlainOptions,
  STATEMENT_ACTIONS,
  visitWithCache,
  walkOf,
} from "../../src/analysis/closure-walk.js";
import { closureOfStatement } from "../../src/analysis/closure.js";
import { componentsOf, frameworkImportOf } from "../../src/analysis/components.js";
import { rawConsoleFindingsOf } from "../../src/analysis/console-check.js";
import { effectFindingsOf } from "../../src/analysis/effects.js";
import { importsOf, importTargetOf } from "../../src/analysis/module-graph.js";
import { componentDigestsOf } from "../../src/analysis/source-digest.js";
import { stateOf } from "../../src/analysis/state.js";
import { projectOf } from "./project.js";

/** Counts compiler, checker and filesystem probes on a shared helper when N components reach it through a barrel. */
function measure(componentCount: number) {
  const files: Record<string, string> = {
    "src/deep.ts": "export const bump = (n: number): number => n + 1;",
    "src/helper.ts": [
      'import { bump } from "./deep.js";',
      "const cache = new Map<string, number>();",
      "export function remember(id: string): number {",
      "  const next = bump(cache.size);",
      "  cache.set(id, next);",
      "  return next;",
      "}",
    ].join("\n"),
    "src/index.ts": 'export * from "./helper.js";',
  };
  for (let i = 0; i < componentCount; i++) {
    files[`src/tool-${String(i)}.ts`] = [
      'import { Tool } from "@agboss/core";',
      'import { remember } from "./index.js";',
      `@Tool({ name: "tool-${String(i)}-tool", effect: "read-only" })`,
      `export class Tool${String(i)} {`,
      "  execute(id: string): number { return remember(id); }",
      "}",
    ].join("\n");
  }
  const project = projectOf(files);
  const components = componentsOf(project);
  const classes = new Set(components.map((one) => one.declaration));
  const helperFile = project.sourceFile("src/helper.ts");
  if (helperFile === undefined) throw new Error("missing src/helper.ts");

  let helperProbes = 0;
  let helperSymbols = 0;
  let helperTypes = 0;
  const realFileExists = project.host.fileExists.bind(project.host);
  vi.spyOn(project.host, "fileExists").mockImplementation((path) => {
    if (path.endsWith("/helper.ts")) helperProbes++;
    return realFileExists(path);
  });
  const realSymbol = project.checker.getSymbolAtLocation.bind(project.checker);
  vi.spyOn(project.checker, "getSymbolAtLocation").mockImplementation((node) => {
    if (node.getSourceFile() === helperFile) helperSymbols++;
    return realSymbol(node);
  });
  const realType = project.checker.getTypeAtLocation.bind(project.checker);
  vi.spyOn(project.checker, "getTypeAtLocation").mockImplementation((node) => {
    if (node.getSourceFile() === helperFile) helperTypes++;
    return realType(node);
  });

  const states = components.flatMap((one) => {
    closureOfStatement(project, one.declaration, {
      boundary: (stmt) => classes.has(stmt as ts.ClassDeclaration),
    });
    return stateOf(project, one, (stmt) => classes.has(stmt as ts.ClassDeclaration));
  });
  effectFindingsOf(project, components);
  components.flatMap((one) => rawConsoleFindingsOf(project, one));
  const digests = componentDigestsOf(project);

  return {
    stateCount: states.length,
    digestCount: digests.size,
    helperProbes,
    helperSymbols,
    helperTypes,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const statementAt = (
  file: ts.SourceFile | undefined,
  index: number,
  label: string,
): ts.Statement => {
  const one = file?.statements[index];
  if (one === undefined) throw new Error(`missing ${label} statement ${String(index)}`);
  return one;
};

const firstNamedImportSymbol = (
  project: ReturnType<typeof projectOf>,
  file: ts.SourceFile,
): ts.Symbol => {
  const importDecl = file.statements[0];
  if (importDecl === undefined || !ts.isImportDeclaration(importDecl))
    throw new Error("missing import");
  const clause = importDecl.importClause?.namedBindings;
  if (clause === undefined || !ts.isNamedImports(clause) || clause.elements[0] === undefined)
    throw new Error("missing named import");
  const sym = project.checker.getSymbolAtLocation(clause.elements[0].name);
  if (sym === undefined) throw new Error("missing symbol");
  return sym;
};

const hasAction = (
  project: ReturnType<typeof projectOf>,
  statement: ts.Statement,
  kind: string,
): boolean =>
  STATEMENT_ACTIONS.get(project)
    ?.get(statement)
    ?.some((action) => action.kind === kind) === true;

describe("per-project analysis caches compute each shared file and statement once", () => {
  it("work done on a shared helper is constant regardless of how many components reach it", () => {
    const small = measure(2);
    vi.restoreAllMocks();
    const larger = measure(10);

    expect(small.stateCount).toBe(2);
    expect(larger.stateCount).toBe(10);
    expect(small.digestCount).toBe(2);
    expect(larger.digestCount).toBe(10);
    // Module resolution probes, symbol lookups and type lookups on the shared helper must not grow with component count
    expect(larger.helperProbes).toBe(small.helperProbes);
    expect(larger.helperSymbols).toBe(small.helperSymbols);
    expect(larger.helperTypes).toBe(small.helperTypes);
  });

  it("caches exportTargetsOf per project and file across multiple barrels", () => {
    const project = projectOf({
      "src/target.ts": "export const x = 1;",
      "src/barrel-a.ts": 'export * from "./target.js";',
      "src/barrel-b.ts": 'export * from "./target.js";',
    });
    const barrelA = project.sourceFile("src/barrel-a.ts");
    const barrelB = project.sourceFile("src/barrel-b.ts");
    const target = project.sourceFile("src/target.ts");
    if (barrelA === undefined || barrelB === undefined || target === undefined)
      throw new Error("missing source files");
    const targets = new Set([target]);
    const sourceFileSpy = vi.spyOn(project, "sourceFile");

    expect(starPathFiles(project, barrelA, targets)).toEqual([barrelA]);
    const afterFirstA = sourceFileSpy.mock.calls.length;
    expect(afterFirstA).toBeGreaterThan(0);

    expect(starPathFiles(project, barrelB, targets)).toEqual([barrelB]);
    const afterB = sourceFileSpy.mock.calls.length;
    expect(afterB).toBeGreaterThan(afterFirstA);

    // Asking barrel A again after barrel B must hit the per-project, per-file cache
    expect(starPathFiles(project, barrelA, targets)).toEqual([barrelA]);
    expect(sourceFileSpy.mock.calls.length).toBe(afterB);
  });

  it("caches plain closures without poisoning from non-plain options", () => {
    const project = projectOf({
      "src/dep.ts": "export const dep = (): number => 1;",
      "src/a.ts": 'import { dep } from "./dep.js"; export const a = (): number => dep();',
      "src/b.ts": 'import { dep } from "./dep.js"; export const b = (): number => dep() + 1;',
    });
    const fileA = project.sourceFile("src/a.ts");
    const fileB = project.sourceFile("src/b.ts");
    const fileDep = project.sourceFile("src/dep.ts");
    if (fileA === undefined || fileB === undefined || fileDep === undefined)
      throw new Error("missing source files");
    const stmtA = fileA.statements[1];
    const stmtB = fileB.statements[1];
    const depStmt = fileDep.statements[0];
    if (stmtA === undefined || stmtB === undefined || depStmt === undefined)
      throw new Error("missing statements");

    const boundary = (stmt: ts.Statement) => stmt === depStmt;
    expect(isPlainOptions({})).toBe(true);
    expect(isPlainOptions({ boundary })).toBe(false);
    expect(isPlainOptions({ opaque: () => undefined })).toBe(false);
    expect(isPlainOptions({ vouch: () => undefined })).toBe(false);
    expect(isPlainOptions({ wholeFiles: {} })).toBe(false);

    // Running with boundary first must not populate the plain cache
    const boundedA = closureOfStatement(project, stmtA, { boundary });
    const plainA1 = closureOfStatement(project, stmtA);
    expect(plainA1).not.toBe(boundedA);
    expect(plainA1.files).toEqual(["src/a.ts", "src/dep.ts"]);

    // Caching stmtB must not evict stmtA from the per-project map
    const plainB = closureOfStatement(project, stmtB);
    expect(plainB.files).toEqual(["src/b.ts", "src/dep.ts"]);
    expect(closureOfStatement(project, stmtA)).toBe(plainA1);
  });

  it("replays cached external, module, moduleCall, and refuse actions accurately", () => {
    const project = projectOf({
      "src/ns.ts": "export const nsVal = 1;",
      "src/dyn.ts": "export const dynVal = 2;",
      "src/alias-target.ts": "export const real = 3;",
      "src/shared.ts": [
        'import { ext } from "some-pkg";',
        'import * as ns from "./ns.js";',
        'import { missing } from "./alias-target.js";',
        "export function useExt(): unknown { return ext; }",
        "export function useNs(): unknown { return ns; }",
        "export function useAlias(): unknown { return missing; }",
        'export function useDyn(): unknown { return import("./dyn.js"); }',
        "export function useComputed(name: string): unknown { return import(name); }",
      ].join("\n"),
      "src/callers.ts": [
        'import { useExt, useNs, useAlias, useDyn, useComputed } from "./shared.js";',
        "export const e1 = (): unknown => useExt();",
        "export const e2 = (): unknown => useExt();",
        "export const n1 = (): unknown => useNs();",
        "export const n2 = (): unknown => useNs();",
        "export const a1 = (): unknown => useAlias();",
        "export const a2 = (): unknown => useAlias();",
        "export const d1 = (): unknown => useDyn();",
        "export const d2 = (): unknown => useDyn();",
        'export const c1 = (): unknown => useComputed("x");',
        'export const c2 = (): unknown => useComputed("x");',
      ].join("\n"),
    });
    const callers = project.sourceFile("src/callers.ts");
    const shared = project.sourceFile("src/shared.ts");
    const stmt = (index: number) => statementAt(callers, index, "caller");
    const sharedStmt = (index: number) => statementAt(shared, index, "shared");
    const noBoundary = { boundary: () => false };

    // External action replay
    const ext1 = closureOfStatement(project, stmt(1), noBoundary);
    const ext2 = closureOfStatement(project, stmt(2), noBoundary);
    expect(ext1.complete).toBe(true);
    expect(ext2.complete).toBe(true);
    expect(ext2.reasons).toEqual([]);
    expect(ext2.externals).toEqual(ext1.externals);
    expect(ext2.externals.length).toBeGreaterThan(0);
    expect(hasAction(project, sharedStmt(3), "external")).toBe(true);

    // Namespace module action replay + vouch (walk.record undefined)
    const ns1 = closureOfStatement(project, stmt(3), noBoundary);
    const ns2 = closureOfStatement(project, stmt(4), noBoundary);
    const nsVouched = closureOfStatement(project, stmt(3), { vouch: () => undefined });
    expect(ns2.complete).toBe(true);
    expect(ns2.files).toEqual(ns1.files);
    expect(ns2.files).toContain("src/ns.ts");
    expect(nsVouched.files).toContain("src/ns.ts");
    expect(hasAction(project, sharedStmt(4), "module")).toBe(true);

    // Unresolvable alias module action replay
    const alias1 = closureOfStatement(project, stmt(5), noBoundary);
    const alias2 = closureOfStatement(project, stmt(6), noBoundary);
    expect(alias2.complete).toBe(true);
    expect(alias2.files).toEqual(alias1.files);
    expect(alias2.files).toContain("src/alias-target.ts");
    expect(hasAction(project, sharedStmt(5), "module")).toBe(true);

    // Dynamic literal import moduleCall replay
    const dyn1 = closureOfStatement(project, stmt(7), noBoundary);
    const dyn2 = closureOfStatement(project, stmt(8), noBoundary);
    expect(dyn2.complete).toBe(true);
    expect(dyn2.files).toEqual(dyn1.files);
    expect(dyn2.files).toContain("src/dyn.ts");
    expect(hasAction(project, sharedStmt(6), "moduleCall")).toBe(true);

    // Computed dynamic import refuse replay
    const comp1 = closureOfStatement(project, stmt(9), noBoundary);
    const comp2 = closureOfStatement(project, stmt(10), noBoundary);
    expect(comp1.complete).toBe(false);
    expect(comp2.complete).toBe(false);
    expect(comp2.reasons).toEqual(comp1.reasons);
    expect(hasAction(project, sharedStmt(7), "refuse")).toBe(true);

    // visitWithCache must bypass STATEMENT_ACTIONS when walk.roots is non-empty
    const targetStmt = sharedStmt(3);
    const rootsWalk = walkOf(project, {});
    rootsWalk.roots = [targetStmt];
    STATEMENT_ACTIONS.get(project)?.delete(targetStmt);
    const visitSpy = vi.fn();
    visitWithCache(rootsWalk, targetStmt, visitSpy);
    expect(visitSpy).toHaveBeenCalledTimes(1);
    expect(STATEMENT_ACTIONS.get(project)?.get(targetStmt)).toBeUndefined();
  });

  it("does not enter package barrel files outside the project when following alias chains", () => {
    const project = projectOf({
      "node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        types: "index.d.ts",
      }),
      "node_modules/pkg/sub.d.ts": "export declare const foo: number;",
      "node_modules/pkg/index.d.ts": 'import "side-pkg";\nexport { foo } from "./sub.js";',
      "src/use.ts": 'import { foo } from "pkg";\nexport const x = (): number => foo;',
    });
    const useFile = project.sourceFile("src/use.ts");
    if (useFile === undefined) throw new Error("missing src/use.ts");
    const stmt = statementAt(useFile, 1, "src/use.ts");
    const chain = aliasChainFiles(project, firstNamedImportSymbol(project, useFile));
    const pkgBarrel = chain.find((file) => file.fileName.endsWith("/pkg/index.d.ts"));
    expect(pkgBarrel).toBeDefined();
    if (pkgBarrel !== undefined) expect(project.pathOf(pkgBarrel)).toBeUndefined();

    const closure = closureOfStatement(project, stmt);
    expect(closure.externals.some((line) => line.includes("side-pkg"))).toBe(false);
    expect(closure.files).toEqual(["src/use.ts"]);
  });

  it("caches frameworkImportsOf, module-graph lookups, and source-project pathOf", () => {
    const project = projectOf({
      "src/a.ts":
        'import { Tool } from "@agboss/core";\nimport { b } from "./b.js";\nexport { b };\nexport { Tool };',
      "src/b.ts": 'import { c } from "./c.js";\nexport const b = c;',
      "src/c.ts": "export const c = 1;",
    });
    const fileA = project.sourceFile("src/a.ts");
    const fileB = project.sourceFile("src/b.ts");
    if (fileA === undefined || fileB === undefined) throw new Error("missing files");

    // components.ts FRAMEWORK_IMPORTS cache
    const filterSpy = vi.spyOn(fileA.statements, "filter");
    expect(frameworkImportOf(fileA, "Tool")).toBe("Tool");
    expect(frameworkImportOf(fileA, "Tool")).toBe("Tool");
    expect(filterSpy).toHaveBeenCalledTimes(1);

    // module-graph.ts FILE_IMPORTS cache
    const importsA = importsOf(project, "src/a.ts");
    importsOf(project, "src/b.ts");
    expect(importsOf(project, "src/a.ts")).toBe(importsA);

    // module-graph.ts IMPORT_TARGETS cache
    const targetAB = importTargetOf(project, fileA, "./b.js");
    importTargetOf(project, fileA, "./c.js");
    importTargetOf(project, fileB, "./c.js");
    expect(importTargetOf(project, fileA, "./b.js")).toBe(targetAB);

    // module-graph.ts RESOLUTION_CACHES cache (shared across different `from` files in same dir)
    const project2 = projectOf({
      "src/a.ts": 'import { c } from "./c.js";\nexport const a = c;',
      "src/b.ts": 'import { c } from "./c.js";\nexport const b = c;',
      "src/c.ts": "export const c = 1;",
    });
    const p2A = project2.sourceFile("src/a.ts");
    const p2B = project2.sourceFile("src/b.ts");
    if (p2A === undefined || p2B === undefined) throw new Error("missing project2 files");
    let p2Probes = 0;
    const realExists2 = project2.host.fileExists.bind(project2.host);
    vi.spyOn(project2.host, "fileExists").mockImplementation((path) => {
      if (path.endsWith("/c.ts")) p2Probes++;
      return realExists2(path);
    });
    expect(importTargetOf(project2, p2A, "./c.js")).toEqual({ kind: "project", path: "src/c.ts" });
    const afterFirst = p2Probes;
    expect(afterFirst).toBeGreaterThan(0);
    expect(importTargetOf(project2, p2B, "./c.js")).toEqual({ kind: "project", path: "src/c.ts" });
    expect(p2Probes).toBe(afterFirst);

    // source-project.ts pathOf cache (already populated by openSourceProject)
    const extLibSpy = vi.spyOn(project.program, "isSourceFileFromExternalLibrary");
    expect(project.pathOf(fileA)).toBe("src/a.ts");
    expect(project.pathOf(fileA)).toBe("src/a.ts");
    expect(extLibSpy).toHaveBeenCalledTimes(0);
  });
});
