import ts from "typescript";
import { importTargetOf } from "./module-graph.js";
import type { SourceProject } from "./source-project.js";

/**
 * What a closure (#997) knows of the modules its code imports (decision 50 of #1453): an import
 * from a third-party package, the framework or a Node built-in is not followed — it is a
 * dependency, not the project's source — but WHICH module and WHICH name the code takes from it is
 * part of its behaviour, so it goes in the closure's text as an external import. Swapping `got` for
 * `ky`, or `readFile` for `unlink` from `node:fs/promises`, changes the text.
 */

/** A name an import takes from a module, as written in the source. */
interface ImportedName {
  readonly specifier: string;
  readonly name: string;
}

const textOfName = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : undefined;

const specifierOf = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && ts.isStringLiteral(node) ? node.text : undefined;

/** The module and the name one import alias takes; undefined for a declaration that is no import of a module. */
export function importedNameOf(alias: ts.Declaration): ImportedName | undefined {
  const made = (
    specifier: string | undefined,
    name: string | undefined,
  ): ImportedName | undefined =>
    specifier === undefined || name === undefined ? undefined : { specifier, name };
  if (ts.isImportSpecifier(alias))
    return made(
      specifierOf(alias.parent.parent.parent.moduleSpecifier),
      textOfName(alias.propertyName ?? alias.name),
    );
  if (ts.isImportClause(alias)) return made(specifierOf(alias.parent.moduleSpecifier), "default");
  if (ts.isNamespaceImport(alias))
    return made(specifierOf(alias.parent.parent.moduleSpecifier), "*");
  if (ts.isExportSpecifier(alias))
    return made(
      specifierOf(alias.parent.parent.moduleSpecifier),
      textOfName(alias.propertyName ?? alias.name),
    );
  if (ts.isNamespaceExport(alias)) return made(specifierOf(alias.parent.moduleSpecifier), "*");
  if (ts.isImportEqualsDeclaration(alias) && ts.isExternalModuleReference(alias.moduleReference))
    return made(specifierOf(alias.moduleReference.expression), "=");
  return undefined;
}

/**
 * The external import line of `specifier` written in `from` — `module#name` — or undefined when
 * the module is a file of the project (its code is the closure's, not a dependency's).
 */
export function externalLine(
  project: SourceProject,
  from: ts.SourceFile,
  specifier: string,
  name: string,
): string | undefined {
  const target = importTargetOf(project, from, specifier);
  if (target.kind === "project") return undefined;
  const module = target.kind === "builtin" ? target.module : specifier.split("\\").join("/");
  return `${module}#${name}`;
}

/**
 * The external import lines of every alias on the way from `symbol` to what it finally names:
 * `import { fmt } from "./barrel.js"` where the barrel re-exports `{ fmt } from "pkg"` reaches `pkg`.
 */
export function externalLinesOf(project: SourceProject, symbol: ts.Symbol): string[] {
  const lines: string[] = [];
  const seen = new Set<ts.Symbol>();
  let current: ts.Symbol | undefined = symbol;
  while (current !== undefined && (current.flags & ts.SymbolFlags.Alias) !== 0) {
    if (seen.has(current)) break;
    seen.add(current);
    const declaration = current.declarations?.[0];
    const imported = declaration === undefined ? undefined : importedNameOf(declaration);
    if (declaration !== undefined && imported !== undefined) {
      const line = externalLine(
        project,
        declaration.getSourceFile(),
        imported.specifier,
        imported.name,
      );
      if (line !== undefined) lines.push(line);
    }
    current = project.checker.getImmediateAliasedSymbol(current);
  }
  return lines;
}

/** `require("…")` (the name is the module system's, however the file got it): its call, when it is one. */
export const isRequireCall = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "require";

/** A bare `import "…"`: loaded for what it does. */
export const isSideEffectImport = (statement: ts.Statement): statement is ts.ImportDeclaration =>
  ts.isImportDeclaration(statement) && statement.importClause === undefined;
