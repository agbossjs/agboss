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

/** `import(…)` or `require(…)`. */
const isLoaderCall = (node: ts.CallExpression): boolean =>
  node.expression.kind === ts.SyntaxKind.ImportKeyword ||
  (ts.isIdentifier(node.expression) && node.expression.text === "require");

/** The module specifier of `import "x"`, `export … from "x"` and `require("x")` / `import("x")` with a literal. */
function literalSpecifierOf(node: ts.Node): string | undefined {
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
function opaqueLoadIn(node: ts.Node): string | undefined {
  if (ts.isCallExpression(node) && isLoaderCall(node) && literalSpecifierOf(node) === undefined)
    return "a module loaded by a name computed at run time (import(expr), require(expr))";
  if (!ts.isIdentifier(node)) return undefined;
  if (OPAQUE_NAMES.has(node.text))
    return `\`${node.text}\`, which loads or runs code its text does not name`;
  return node.text === "require" ? requireUseIn(node) : undefined;
}

/**
 * Refuses a config that loads code by a computed name, by an alias, or from text, or names a relative module that
 * does not resolve: it reaches code its text does not name. `resolves` says whether a relative reference is a file.
 */
export function refuseUnfollowable(
  file: string,
  text: string,
  resolves: (reference: string) => boolean,
): void {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const refuse = (reason: string): never => {
    throw new SurfaceError({
      path: "runner-config",
      reason: `${relative(dirname(file), file)}: ${reason}: the policy surface cannot follow it`,
    });
  };
  const visit = (node: ts.Node): void => {
    const opaque = opaqueLoadIn(node);
    if (opaque !== undefined) refuse(opaque);
    const specifier = literalSpecifierOf(node);
    if (specifier?.startsWith(".") === true && !resolves(specifier))
      refuse(`the module "${specifier}" it loads is not a file of the project`);
    ts.forEachChild(node, visit);
  };
  visit(source);
}
