import type ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closureOfStatement } from "../../src/analysis/closure.js";
import { componentsOf } from "../../src/analysis/components.js";
import { rawConsoleFindingsOf } from "../../src/analysis/console-check.js";
import { effectFindingsOf } from "../../src/analysis/effects.js";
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
});
