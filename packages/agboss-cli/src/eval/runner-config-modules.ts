import { builtinModules } from "node:module";
import ts from "typescript";
import { literalSpecifierOf } from "./runner-config-loads.js";

/** The module declarations of a runner config (see `runner-config-allow`): literal specifiers, and what they bind. */

/** What a refused construct throws; the message names it. */
export class Refused extends Error {}

export const refuse = (what: string): never => {
  throw new Refused(what);
};

export const kindOf = (node: ts.Node): string =>
  `\`${node.getText().slice(0, 40).split("\n")[0] ?? ""}\` (${ts.SyntaxKind[node.kind]})`;

/** The names a file's imports bind: of imported code, and of a builtin (which may not be used in an expression). */
export interface Names {
  readonly imported: Set<string>;
  readonly builtin: Set<string>;
  /** Imported by default or by name from a package: the only names a config may call. */
  readonly callable: Set<string>;
}

/** Modules a config may import; nothing reached through them is used (their bindings may not appear in an expression). */
const BUILTINS: ReadonlySet<string> = new Set(["node:path", "node:url", "path", "url"]);

/** A bare package name (`pkg`, `@scope/pkg`, `pkg/sub`), no path, no scheme, no drive. */
const BARE_PACKAGE =
  /^(?:@[a-z0-9~_-][a-z0-9~._-]*\/)?[a-z0-9~_-][a-z0-9~._-]*(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9~._@+-]+)*$/;

/** Node's own modules, with or without `node:`: Node resolves them before any package of that name. */
const NODE_MODULES: ReadonlySet<string> = new Set(
  builtinModules.map((name) => name.split("/")[0] ?? name),
);

const isRelative = (specifier: string): boolean =>
  specifier === "." ||
  specifier === ".." ||
  specifier.startsWith("./") ||
  specifier.startsWith("../");

/** The specifier of a module declaration: a relative file, a package, or `node:path` / `node:url`. */
function specifierOk(specifier: string, imports: string[]): void {
  if (isRelative(specifier)) {
    imports.push(specifier);
    return;
  }
  const refused =
    !BUILTINS.has(specifier) &&
    (specifier.startsWith("node:") ||
      NODE_MODULES.has(specifier.split("/")[0] ?? "") ||
      !BARE_PACKAGE.test(specifier));
  if (refused)
    refuse(
      `the module "${specifier}", which is neither a relative file, a package nor \`node:path\` / \`node:url\``,
    );
}

/** The names an import declaration binds: builtin ones are kept apart, they may not be used in an expression. */
function bindImport(statement: ts.ImportDeclaration, specifier: string, scope: Names): void {
  const bound = BUILTINS.has(specifier) ? scope.builtin : scope.imported;
  const clause = statement.importClause;
  // a function of a package is callable; a relative file's, a builtin's and a namespace's members are not
  const calls = bound === scope.imported && !isRelative(specifier);
  const bind = (name: string, callable = calls): void => {
    bound.add(name);
    if (callable) scope.callable.add(name);
  };
  if (clause?.name !== undefined) bind(clause.name.text);
  const named = clause?.namedBindings;
  if (named === undefined) return;
  if (ts.isNamespaceImport(named)) bind(named.name.text, false);
  else for (const one of named.elements) bind(one.name.text);
}

/** The module declarations: literal specifiers only. */
export function moduleOk(
  statement: ts.ImportDeclaration | ts.ExportDeclaration,
  scope: Names,
  imports: string[],
): void {
  if (statement.moduleSpecifier === undefined) return;
  const specifier = literalSpecifierOf(statement);
  if (specifier === undefined)
    refuse(`${kindOf(statement)}, a module named by something that is not a literal`);
  else {
    specifierOk(specifier, imports);
    if (ts.isImportDeclaration(statement)) bindImport(statement, specifier, scope);
  }
}
