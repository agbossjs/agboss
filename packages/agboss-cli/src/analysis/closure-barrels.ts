import ts from "typescript";
import { importedNameOf } from "./closure-imports.js";
import { importTargetOf } from "./module-graph.js";
import type { SourceProject } from "./source-project.js";

/**
 * The barrels on the way from a reference to the declaration it names (decision 80 of #1453): the
 * resolution stays precise — the closure takes the declaration, not the barrel's other exports —
 * but a barrel is a module that runs when it is imported, so its top-level code is part of what the
 * reference brings in. A barrel is a file the alias chain passes through (`export { x } from`), or
 * one an `export *` path from the imported module leads through to the declaration's file.
 */

const projectFileOf = (
  project: SourceProject,
  from: ts.SourceFile,
  specifier: string,
): ts.SourceFile | undefined => {
  const target = importTargetOf(project, from, specifier);
  return target.kind === "project" ? project.sourceFile(target.path) : undefined;
};

/** The files the alias declarations of a chain are in. */
export function aliasChainFiles(project: SourceProject, symbol: ts.Symbol): ts.SourceFile[] {
  const files: ts.SourceFile[] = [];
  const seen = new Set<ts.Symbol>();
  let current: ts.Symbol | undefined = symbol;
  while (
    current !== undefined &&
    (current.flags & ts.SymbolFlags.Alias) !== 0 &&
    !seen.has(current)
  ) {
    seen.add(current);
    const declaration = current.declarations?.[0];
    if (declaration !== undefined) {
      files.push(declaration.getSourceFile());
      const imported = importedNameOf(declaration);
      const module =
        imported === undefined
          ? undefined
          : projectFileOf(project, declaration.getSourceFile(), imported.specifier);
      if (module !== undefined) files.push(module);
    }
    current = project.checker.getImmediateAliasedSymbol(current);
  }
  return files;
}

/** The files of `export * from` paths that lead from `start` to one of `targets`. */
export function starPathFiles(
  project: SourceProject,
  start: ts.SourceFile,
  targets: ReadonlySet<ts.SourceFile>,
): ts.SourceFile[] {
  const through: ts.SourceFile[] = [];
  const visited = new Set<ts.SourceFile>();
  const reaches = (file: ts.SourceFile): boolean => {
    if (targets.has(file)) return true;
    if (visited.has(file)) return false;
    visited.add(file);
    let found = false;
    for (const statement of file.statements) {
      if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const next = projectFileOf(project, file, statement.moduleSpecifier.text);
      if (next !== undefined && reaches(next)) found = true;
    }
    if (found) through.push(file);
    return found;
  };
  reaches(start);
  return through;
}
