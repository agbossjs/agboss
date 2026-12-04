import { dirname, relative } from "node:path";
import { SurfaceError } from "@agboss/core/internal";
import ts from "typescript";

/**
 * What the policy surface cannot follow in a test runner's configuration (#1466): a module loaded by a computed
 * name, a loader reached by another name, code made from text, a relative module that is no file of the project.
 */

/** Names no static reading can follow: code made from text, a loader made on the fly. */
const OPAQUE_NAMES: ReadonlySet<string> = new Set([
  "eval",
  "Function",
  "createRequire",
  "mainModule",
]);

/** Modules whose use runs code a config's text does not name, or reaches the process, the loader or a thread. */
const FORBIDDEN_MODULES: ReadonlySet<string> = new Set([
  "vm",
  "module",
  "child_process",
  "worker_threads",
  "cluster",
  "repl",
  "inspector",
  "v8",
]);

/** Objects through which a computed key reaches the loader or the realm: `globalThis["req" + "uire"]`. */
const REALM_OBJECTS: ReadonlySet<string> = new Set([
  "globalThis",
  "global",
  "self",
  "window",
  "module",
  "process",
  "exports",
  "require",
]);

/** A bare package name (`pkg`, `@scope/pkg`, `pkg/sub`), no path, no scheme, no drive. */
const BARE_PACKAGE =
  /^(?:@[a-z0-9~_-][a-z0-9~._-]*\/)?[a-z0-9~_-][a-z0-9~._-]*(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9~._@+-]+)*$/;

/** Whether a specifier is relative: `.`, `..`, `./x`, `../x`. */
const isRelative = (specifier: string): boolean =>
  specifier === "." ||
  specifier === ".." ||
  specifier.startsWith("./") ||
  specifier.startsWith("../");

/** Why a literal specifier is a module the surface cannot follow; none when it is a relative path or a package. */
function specifierRefusal(specifier: string): string | undefined {
  if (isRelative(specifier)) return undefined;
  const builtin = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  if (FORBIDDEN_MODULES.has(builtin.split("/")[0] ?? ""))
    return `the module "${specifier}", which runs or loads code its text does not name`;
  if (specifier.startsWith("node:") && BARE_PACKAGE.test(builtin)) return undefined;
  return BARE_PACKAGE.test(specifier)
    ? undefined
    : `the module "${specifier}", which is neither a relative path nor a package name (an absolute path, a URL, a drive)`;
}

/** Why a node reaches the loader or the realm by a name computed at run time; none when it does not. */
function computedAccessIn(node: ts.Node, namespaces: ReadonlySet<string>): string | undefined {
  if (
    ts.isElementAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    (REALM_OBJECTS.has(node.expression.text) || namespaces.has(node.expression.text))
  )
    return `\`${node.expression.text}[…]\`, a member of the realm reached by a computed key`;
  if (ts.isPropertyAccessExpression(node) && node.name.text === "constructor")
    return "`.constructor`, the way to `Function` without its name";
  return undefined;
}

/** `import(…)` or `require(…)`. */
const isLoaderCall = (node: ts.CallExpression): boolean =>
  node.expression.kind === ts.SyntaxKind.ImportKeyword ||
  (ts.isIdentifier(node.expression) && node.expression.text === "require");

/** The module specifier of `import "x"`, `export … from "x"` and `require("x")` / `import("x")` with a literal. */
export function literalSpecifierOf(node: ts.Node): string | undefined {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteralLike(node.moduleSpecifier)
  )
    return node.moduleSpecifier.text;
  if (!ts.isCallExpression(node) || !isLoaderCall(node) || node.arguments.length !== 1)
    return undefined;
  const [argument] = node.arguments;
  return argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
}

/** Why `require` as this identifier is no plain call; none when it is one. */
function requireUseIn(node: ts.Identifier): string | undefined {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return "`.require` of an object (module.require, globalThis.require): the load";
  const isCallee = ts.isCallExpression(parent) && parent.expression === node;
  return isCallee
    ? undefined
    : "`require` used as a value (an alias, an argument): the calls made through it";
}

/** Why a node is a load the surface cannot follow; none when it is not one. */
function opaqueLoadIn(node: ts.Node, namespaces: ReadonlySet<string>): string | undefined {
  if (ts.isCallExpression(node) && isLoaderCall(node) && literalSpecifierOf(node) === undefined)
    return "a module loaded by a name computed at run time (import(expr), require(expr))";
  const computed = computedAccessIn(node, namespaces);
  if (computed !== undefined) return computed;
  if (!ts.isIdentifier(node)) return undefined;
  if (OPAQUE_NAMES.has(node.text))
    return `\`${node.text}\`, which loads or runs code its text does not name`;
  return node.text === "require" ? requireUseIn(node) : undefined;
}

/**
 * Refuses a config that loads code by a computed name, by an alias, or from text, a module that is no relative path
 * and no package name, or a relative module that does not resolve: it reaches code its text does not name.
 * `resolves` says whether a relative reference is a file. Returns every relative module the config loads.
 */
export function refuseUnfollowable(
  file: string,
  text: string,
  resolves: (reference: string) => boolean,
): string[] {
  const relatives: string[] = [];
  // `import * as ns from "…"`: a computed key on a namespace reaches a member the text does not name
  const namespaces = new Set<string>();
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    if (clause?.name !== undefined) namespaces.add(clause.name.text);
    if (clause?.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings))
      namespaces.add(clause.namedBindings.name.text);
  }
  const refuse = (reason: string): never => {
    throw new SurfaceError({
      path: "runner-config",
      reason: `${relative(dirname(file), file)}: ${reason}: the policy surface cannot follow it`,
    });
  };
  const visit = (node: ts.Node): void => {
    const opaque = opaqueLoadIn(node, namespaces);
    if (opaque !== undefined) refuse(opaque);
    const specifier = literalSpecifierOf(node);
    if (specifier !== undefined) {
      const why = specifierRefusal(specifier);
      if (why !== undefined) refuse(why);
      if (isRelative(specifier)) {
        if (!resolves(specifier))
          refuse(`the module "${specifier}" it loads is not a file of the project`);
        relatives.push(specifier);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return relatives;
}
