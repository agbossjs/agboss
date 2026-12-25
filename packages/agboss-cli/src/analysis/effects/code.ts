import ts from "typescript";
import { ambientUsesOf } from "../ambient.js";
import { closureOfStatement } from "../closure.js";
import { importsOf, packageOf } from "../module-graph.js";
import type { SourceProject } from "../source-project.js";
import { decoratorNamed, statedEffect } from "./declared.js";
import { AMBIENT_CHAINS, AMBIENT_NAMES, IO_NODE } from "./model.js";

/**
 * The code a component holds, read through its closure (#997): the ambient I/O it uses, the runtime
 * imports it loads and the Node I/O modules it calls — itself or through any helper of the project,
 * but not through a service it injects, whose own statement stands for its code.
 */

/** The ambient I/O a piece of code uses: the names and the chains, sorted. */
export function ambientIo(project: SourceProject, nodes: readonly ts.Node[]): readonly string[] {
  const found = new Set<string>();
  for (const node of nodes)
    for (const use of ambientUsesOf(project, node)) {
      if (AMBIENT_NAMES.has(use.name)) found.add(use.name);
      const chain = AMBIENT_CHAINS.find(
        (one) => use.chain === one || use.chain.startsWith(`${one}.`),
      );
      if (chain !== undefined) found.add(chain);
    }
  return [...found].sort();
}

/** The name an import is told by in a finding. */
function importName(edge: ReturnType<typeof importsOf>[number]): string {
  const { target } = edge;
  if (target.kind === "package") return packageOf(target.module);
  if (target.kind === "builtin") return `node:${target.module}`;
  return edge.specifier ?? "a computed import";
}

/** The runtime imports of `files` that `isBuiltinAllowed` does not let through (a package, an unresolved path, a built-in off the list). */
export function foreignImports(
  project: SourceProject,
  files: readonly string[],
  isBuiltinAllowed: (module: string) => boolean,
): readonly string[] {
  const found = new Set<string>();
  for (const file of files)
    for (const edge of importsOf(project, file)) {
      const { target } = edge;
      const isLocal = edge.form === "type" || target.kind === "agboss" || target.kind === "project";
      if (isLocal || (target.kind === "builtin" && isBuiltinAllowed(target.module))) continue;
      found.add(importName(edge));
    }
  return [...found].sort();
}

/** The module an import binding (`import { a }`, `import * as a`, `import a`) comes from. */
function moduleOfBinding(declaration: ts.Declaration | undefined): string | undefined {
  const isBinding =
    declaration !== undefined &&
    (ts.isImportSpecifier(declaration) ||
      ts.isNamespaceImport(declaration) ||
      ts.isImportClause(declaration));
  const clause = isBinding ? ts.findAncestor(declaration, ts.isImportDeclaration) : undefined;
  return clause !== undefined && ts.isStringLiteral(clause.moduleSpecifier)
    ? clause.moduleSpecifier.text
    : undefined;
}

/** The Node I/O module a name of an import statement comes from; undefined for any other name. */
function ioModuleOf(project: SourceProject, node: ts.Identifier): string | undefined {
  const from = moduleOfBinding(project.checker.getSymbolAtLocation(node)?.declarations?.[0]);
  const module = from?.replace(/^node:/, "");
  return module !== undefined && IO_NODE.has(module) ? `node:${module}` : undefined;
}

const USED_IO_MODULES = new WeakMap<SourceProject, Map<ts.Node, readonly string[]>>();

function ioModulesOf(project: SourceProject, node: ts.Node): readonly string[] {
  let byNode = USED_IO_MODULES.get(project);
  if (byNode === undefined) {
    byNode = new Map();
    USED_IO_MODULES.set(project, byNode);
  }
  const cached = byNode.get(node);
  if (cached !== undefined) return cached;
  const found = new Set<string>();
  const visit = (current: ts.Node): void => {
    const module = ts.isIdentifier(current) ? ioModuleOf(project, current) : undefined;
    if (module !== undefined) found.add(module);
    ts.forEachChild(current, visit);
  };
  visit(node);
  const result = [...found];
  byNode.set(node, result);
  return result;
}

/** The Node I/O modules (`node:fs`, `node:http`, …) whose imported names the code uses. */
export function usedIoModules(
  project: SourceProject,
  nodes: readonly ts.Node[],
): readonly string[] {
  const found = new Set<string>();
  for (const node of nodes) for (const module of ioModulesOf(project, node)) found.add(module);
  return [...found].sort();
}

/** Whether a class says what it does, or is a port or a service the effect statements stand for. */
function isTrusted(statement: ts.Statement): boolean {
  if (!ts.isClassDeclaration(statement)) return false;
  return (
    statedEffect(statement) !== undefined ||
    decoratorNamed(statement, "Injectable") !== undefined ||
    decoratorNamed(statement, "Port") !== undefined
  );
}

interface OwnedClosure {
  readonly statements: readonly ts.Statement[];
  readonly files: readonly string[];
}

const OWNED_CLOSURES = new WeakMap<SourceProject, Map<ts.ClassDeclaration, OwnedClosure>>();

/** The statements and files a component's code can reach in the project, without what only a service it injects reaches. */
export function closureOf(project: SourceProject, declaration: ts.ClassDeclaration): OwnedClosure {
  let byClass = OWNED_CLOSURES.get(project);
  if (byClass === undefined) {
    byClass = new Map();
    OWNED_CLOSURES.set(project, byClass);
  }
  const cached = byClass.get(declaration);
  if (cached !== undefined) return cached;
  const whole = closureOfStatement(project, declaration);
  const behind = new Set<ts.Statement>();
  for (const entry of whole.entries)
    if (entry.statement !== declaration && isTrusted(entry.statement))
      for (const inner of closureOfStatement(project, entry.statement).entries)
        behind.add(inner.statement);
  const own = whole.entries.filter(
    (one) => one.statement === declaration || !behind.has(one.statement),
  );
  const result = {
    statements: own.map((one) => one.statement),
    files: [...new Set(own.map((one) => one.file))].sort(),
  };
  byClass.set(declaration, result);
  return result;
}

/** Whether the class carries `@AllowAmbientEffects`. */
export const allowsAmbient = (declaration: ts.ClassDeclaration): boolean =>
  decoratorNamed(declaration, "AllowAmbientEffects") !== undefined;
