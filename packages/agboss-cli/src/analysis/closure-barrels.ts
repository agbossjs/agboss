import ts from "typescript";
import { aliasDeclarationOf, importedNameOf } from "./closure-imports.js";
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
    const declaration = aliasDeclarationOf(current);
    files.push(declaration.getSourceFile());
    const imported = importedNameOf(declaration);
    const module =
      imported === undefined
        ? undefined
        : projectFileOf(project, declaration.getSourceFile(), imported.specifier);
    if (module !== undefined) files.push(module);
    current = project.checker.getImmediateAliasedSymbol(current);
  }
  return files;
}

const EXPORT_TARGETS = new WeakMap<SourceProject, Map<ts.SourceFile, readonly ts.SourceFile[]>>();

/** The project files a file's `export … from` declarations point to, cached per project. */
function exportTargetsOf(project: SourceProject, file: ts.SourceFile): readonly ts.SourceFile[] {
  let byFile = EXPORT_TARGETS.get(project);
  if (byFile === undefined) {
    byFile = new Map();
    EXPORT_TARGETS.set(project, byFile);
  }
  const cached = byFile.get(file);
  if (cached !== undefined) return cached;
  const targets: ts.SourceFile[] = [];
  for (const statement of file.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const next = projectFileOf(project, file, statement.moduleSpecifier.text);
    if (next !== undefined) targets.push(next);
  }
  byFile.set(file, targets);
  return targets;
}

/** The files of `export * from` paths that lead from `start` to one of `targets`. */
export function starPathFiles(
  project: SourceProject,
  start: ts.SourceFile,
  targets: ReadonlySet<ts.SourceFile>,
): ts.SourceFile[] {
  const through: ts.SourceFile[] = [];
  // what each file was found to lead to: a file two paths pass through leads where it led the first time
  const leads = new Map<ts.SourceFile, boolean>();
  const reaches = (file: ts.SourceFile): boolean => {
    if (targets.has(file)) return true;
    const known = leads.get(file);
    if (known !== undefined) return known;
    // a path that comes back to a file it is still walking leads nowhere new
    leads.set(file, false);
    let found = false;
    for (const next of exportTargetsOf(project, file)) if (reaches(next)) found = true;
    leads.set(file, found);
    if (found) through.push(file);
    return found;
  };
  reaches(start);
  return through;
}
