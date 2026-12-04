import ts from "typescript";
import { importsOf } from "./module-graph.js";
import type { SourceProject } from "./source-project.js";
import { TEST_NAME } from "./test-files.js";

/**
 * Which classes a test file references (#997): what it imports — barrels and renames resolved by the
 * checker, so `import { X as Y } from "./index.js"` is `X` of the file that declares it — and what a
 * helper it imports (a shared runner, a fixture) imports, as long as the helper holds no component
 * itself: a component's own imports are its dependencies, not what the test tests.
 */

/** The `file#Class` a class declaration is. */
function idOf(project: SourceProject, declaration: ts.Declaration): string | undefined {
  if (!ts.isClassDeclaration(declaration) || declaration.name === undefined) return undefined;
  const path = project.pathOf(declaration.getSourceFile());
  return path === undefined ? undefined : `${path}#${declaration.name.text}`;
}

/** The symbol an alias (an import, a re-export) stands for; the symbol itself otherwise. */
function resolved(project: SourceProject, symbol: ts.Symbol | undefined): ts.Symbol | undefined {
  return symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias
    ? project.checker.getAliasedSymbol(symbol)
    : symbol;
}

/** The classes a symbol is declared as. */
function classIdsOf(project: SourceProject, symbol: ts.Symbol | undefined): string[] {
  return (resolved(project, symbol)?.declarations ?? []).flatMap((declaration) => {
    const id = idOf(project, declaration);
    return id === undefined ? [] : [id];
  });
}

/** The classes a namespace import (`import * as m`) brings. */
function namespaceClassIds(project: SourceProject, name: ts.Identifier): string[] {
  const module = resolved(project, project.checker.getSymbolAtLocation(name));
  return module === undefined
    ? []
    : project.checker
        .getExportsOfModule(module)
        .flatMap((exported) => classIdsOf(project, exported));
}

/** The classes one import declaration brings. */
function importedClassIds(project: SourceProject, statement: ts.ImportDeclaration): string[] {
  const clause = statement.importClause;
  if (clause === undefined) return [];
  const bindings = clause.namedBindings;
  const names = [
    ...(clause.name === undefined ? [] : [clause.name]),
    ...(bindings !== undefined && ts.isNamedImports(bindings)
      ? bindings.elements.map((element) => element.name)
      : []),
  ];
  const own = names.flatMap((name) =>
    classIdsOf(project, project.checker.getSymbolAtLocation(name)),
  );
  return bindings !== undefined && ts.isNamespaceImport(bindings)
    ? [...own, ...namespaceClassIds(project, bindings.name)]
    : own;
}

/** The classes one file names through its imports. */
function directReferences(project: SourceProject, path: string): string[] {
  const file = project.sourceFile(path);
  const statements: readonly ts.Statement[] = file?.statements ?? [];
  return statements
    .filter((statement): statement is ts.ImportDeclaration => ts.isImportDeclaration(statement))
    .flatMap((statement) => importedClassIds(project, statement));
}

/** What a test file references: its own imports, and those of the helpers it reaches. */
export function referencesOf(
  project: SourceProject,
  path: string,
  componentFiles: ReadonlySet<string>,
): ReadonlySet<string> {
  const references = new Set(directReferences(project, path));
  const seen = new Set([path]);
  const queue = [path];
  for (const current of queue) {
    for (const edge of importsOf(project, current)) {
      if (edge.target.kind !== "project" || edge.form === "type") continue;
      const next = edge.target.path;
      if (seen.has(next) || componentFiles.has(next) || TEST_NAME.test(next)) continue;
      seen.add(next);
      queue.push(next);
      for (const id of directReferences(project, next)) references.add(id);
    }
  }
  return references;
}
