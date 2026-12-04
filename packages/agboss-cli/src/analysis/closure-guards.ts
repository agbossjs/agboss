import ts from "typescript";
import { refuse, type Walk } from "./closure-walk.js";

/**
 * What a walk refuses to vouch for, beyond a module it cannot follow (#1467): a component's body that code reads, and the ambient
 * reach of the network. A digest is made of text; what a component's member does, or what a server answers, is not in it.
 */

/** The names of the globals that reach the network: they are not imported, so the closure's externals record them as `global#<name>`. */
const NETWORK_GLOBALS: ReadonlySet<string> = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "importScripts",
]);

/** Whether an identifier names a property (`x.fetch`, `{ fetch: 1 }`), not a variable. */
const isPropertyName = (id: ts.Identifier): boolean =>
  (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) ||
  (ts.isPropertyAssignment(id.parent) && id.parent.name === id) ||
  (ts.isBindingElement(id.parent) && id.parent.propertyName === id) ||
  ts.isMethodDeclaration(id.parent) ||
  ts.isPropertyDeclaration(id.parent);

/** A network global the identifier names, as an external line; none for any other identifier. */
export function networkGlobalOf(
  walk: Walk,
  id: ts.Identifier,
  declarations: readonly ts.Declaration[],
): string | undefined {
  if (!NETWORK_GLOBALS.has(id.text)) return undefined;
  if (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) {
    const base = id.parent.expression;
    if (!(ts.isIdentifier(base) && (base.text === "globalThis" || base.text === "window")))
      return undefined;
  } else if (isPropertyName(id)) return undefined;
  const ownDeclaration = declarations.some(
    (one) => walk.project.pathOf(one.getSourceFile()) !== undefined,
  );
  return ownDeclaration ? undefined : `global#${id.text}`;
}

/** The component classes a walk met and did not enter, used as more than a bare name: what the code does with their members is not in the digest. */
export function guardOpaqueUse(
  walk: Walk,
  id: ts.Identifier,
  declarations: readonly ts.Declaration[],
): void {
  const { opaque, opaqueUse } = walk;
  if (opaque === undefined || opaqueUse === undefined || opaqueUse(id)) return;
  // `Tool.validate(x)` is one use, of `Tool`: the member's own name is not another
  if (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) return;
  const statements = declarations.flatMap((one) => {
    const top = ts.findAncestor(one, (node) => ts.isSourceFile(node.parent)) as
      ts.Statement | undefined;
    return top === undefined ? [] : [top];
  });
  if (statements.some((one) => !walk.entries.has(one) && opaque(one) !== undefined))
    refuse(
      walk,
      `${walk.project.pathOf(id.getSourceFile()) ?? "?"}: ${id.text} is a component used as more than a name (a member of it, a call, a value): its body is not in the digest, so what the code does with it cannot be vouched for`,
    );
}
