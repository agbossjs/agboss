import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { SourceProject } from "../analysis/source-project.js";
import { isOutside } from "../analysis/source-project.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/** One resolved reference to a component class symbol, found by the TypeScript language service (#1625). */
export interface SymbolReference {
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly prefixText: string;
  readonly suffixText: string;
}

/**
 * Every reference to `target`'s class symbol across `project`'s files as `workspace` holds them. Uses
 * `ts.LanguageService.findRenameLocations`, so another workflow's class sharing the same bare name is never matched.
 */
export function findTargetReferences(
  project: SourceProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
): readonly SymbolReference[] {
  const abs = (path: string): string => join(project.root, path);
  const files = project.files.map(abs);
  const textOf = (file: string): string | undefined => {
    if (!file.startsWith(`${project.root}/`)) return undefined;
    const path = file.slice(project.root.length + 1);
    return isOutside(path) ? undefined : workspace.read(path);
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => files,
    getScriptVersion: () => "1",
    getScriptSnapshot: (file) => {
      const text = textOf(file) ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => project.root,
    getCompilationSettings: () => project.options,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (file) => textOf(file) !== undefined || ts.sys.fileExists(file),
    readFile: (file) => textOf(file) ?? ts.sys.readFile(file),
    directoryExists: (dir) => ts.sys.directoryExists(dir),
    getDirectories: (dir) => ts.sys.getDirectories(dir),
  };
  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  const identifier = target.declaration.name;
  if (identifier === undefined) return [];
  const locations =
    service.findRenameLocations(abs(target.file), identifier.getStart(), false, false, {
      providePrefixAndSuffixTextForRename: false,
    }) ?? [];
  const known = new Set(project.files);
  return locations.flatMap((location): SymbolReference[] => {
    const path = location.fileName.slice(project.root.length + 1);
    if (!known.has(path)) return [];
    return [
      {
        file: path,
        start: location.textSpan.start,
        end: location.textSpan.start + location.textSpan.length,
        prefixText: location.prefixText ?? "",
        suffixText: location.suffixText ?? "",
      },
    ];
  });
}

/** Whether `target`'s file exports `target.className` as its default export. */
function isDefaultExported(project: SourceProject, target: ComponentTarget): boolean {
  const modifiers = ts.getCombinedModifierFlags(target.declaration);
  if (modifiers & ts.ModifierFlags.Default) return true;
  const source = project.sourceFile(target.file);
  // Stryker disable next-line BooleanLiteral: when sourceFile(target.file) is undefined, pathOf(resolvedFile) === target.file never holds so hasDefault is unread
  if (source === undefined) return false;
  return source.statements.some(
    (stmt) =>
      ts.isExportAssignment(stmt) &&
      !stmt.isExportEquals &&
      ts.isIdentifier(stmt.expression) &&
      stmt.expression.text === target.className,
  );
}

/** Whether an import clause brings `targetName` (or `default`) in under a different local name. */
function importsAliased(clause: ts.ImportClause, targetName: string, hasDefault: boolean): boolean {
  if (clause.name !== undefined && hasDefault) return true;
  const bindings = clause.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) return false;
  return bindings.elements.some((element) => {
    const exported = element.propertyName?.text;
    return exported === targetName || (exported === "default" && hasDefault);
  });
}

/** Whether `statement` imports `target`'s module with a default or aliased binding. */
function importsTargetAliased(
  project: SourceProject,
  source: ts.SourceFile,
  statement: ts.Statement,
  target: ComponentTarget,
  hasDefault: boolean,
): boolean {
  if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) return false;
  if (!ts.isStringLiteral(statement.moduleSpecifier)) return false;
  const { resolvedModule } = ts.resolveModuleName(
    statement.moduleSpecifier.text,
    source.fileName,
    project.options,
    project.host,
  );
  if (resolvedModule === undefined) return false;
  const resolved = resolvedModule.resolvedFileName.startsWith(`${project.root}/`)
    ? resolvedModule.resolvedFileName.slice(project.root.length + 1)
    : resolvedModule.resolvedFileName;
  const resolvedFile = project.sourceFile(resolved);
  if (resolvedFile === undefined) return false;
  return (
    project.pathOf(resolvedFile) === target.file &&
    importsAliased(statement.importClause, target.className, hasDefault)
  );
}

/** The project file a statement of `source` imports or re-exports, if it names one. */
function importedBy(
  project: SourceProject,
  source: ts.SourceFile,
  statement: ts.Statement,
): string | undefined {
  if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return undefined;
  const specifier = statement.moduleSpecifier;
  if (specifier === undefined || !ts.isStringLiteral(specifier)) return undefined;
  const { resolvedModule } = ts.resolveModuleName(
    specifier.text,
    source.fileName,
    project.options,
    project.host,
  );
  const file = resolvedModule?.resolvedFileName;
  return file?.startsWith(`${project.root}/`) ? file.slice(project.root.length + 1) : undefined;
}

/** The project files `path` imports or re-exports, and those they do, `path` included. */
export function importClosure(project: SourceProject, path: string): ReadonlySet<string> {
  const seen = new Set([path]);
  for (const next of seen) {
    const source = project.sourceFile(next);
    if (source === undefined) continue;
    for (const statement of source.statements) {
      const imported = importedBy(project, source, statement);
      if (imported !== undefined) seen.add(imported);
    }
  }
  return seen;
}

/** Whether `path` references any symbol declared in `otherFiles` (never bare className). */
export function referencesOtherFiles(
  project: SourceProject,
  path: string,
  otherFiles: ReadonlySet<string>,
): boolean {
  const source = project.sourceFile(path);
  if (source === undefined) return false;
  let shared = false;
  const scan = (node: ts.Node): void => {
    if (shared || ts.isImportDeclaration(node) || ts.isImportSpecifier(node)) return;
    const symbol = ts.isIdentifier(node) ? project.checker.getSymbolAtLocation(node) : undefined;
    const resolved =
      symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias
        ? project.checker.getAliasedSymbol(symbol)
        : symbol;
    if (
      resolved?.declarations?.some((decl) => {
        const declPath = project.pathOf(decl.getSourceFile());
        return declPath !== undefined && otherFiles.has(declPath);
      })
    ) {
      shared = true;
      return;
    }
    ts.forEachChild(node, scan);
  };
  ts.forEachChild(source, scan);
  return shared;
}

/** Files importing `target`'s module with a default or aliased binding (missed by `findRenameLocations`). */
export function findAliasedImports(
  project: SourceProject,
  target: ComponentTarget,
): readonly string[] {
  const hasDefault = isDefaultExported(project, target);
  const found = project.files.filter((path) => {
    if (path === target.file) return false;
    const source = project.sourceFile(path);
    return (
      source?.statements.some((statement) =>
        importsTargetAliased(project, source, statement, target, hasDefault),
      ) ?? false
    );
  });
  return found.sort();
}
