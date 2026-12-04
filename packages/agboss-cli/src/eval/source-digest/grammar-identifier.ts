import ts from "typescript";
import { isBareName } from "./bare-names.js";
import { bindsValue, isOpaque, type Cx, type Rule } from "./grammar-context.js";
import { GLOBALS } from "./grammar-names.js";

/** Whether an identifier is where a name is given or a member is named, not where a value is read. */
function isNamePosition(id: ts.Identifier): boolean {
  const parent = id.parent as { name?: ts.Node; propertyName?: ts.Node };
  return (
    (parent.name === id && !ts.isShorthandPropertyAssignment(parent as ts.Node)) ||
    parent.propertyName === id
  );
}

/** How a global is used where the identifier stands. */
function globalUseOf(id: ts.Identifier): "member" | "call" | "new" | "value" {
  const { parent } = id;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === id) return "member";
  if (ts.isCallExpression(parent) && parent.expression === id) return "call";
  if (ts.isNewExpression(parent) && parent.expression === id) return "new";
  return "value";
}

/** What a global may be used for where the identifier stands, or why not. */
function globalConcern(id: ts.Identifier): string | undefined {
  const use = Object.hasOwn(GLOBALS, id.text) ? GLOBALS[id.text] : undefined;
  if (use === undefined) return `${id.text} is a global outside the safe list`;
  const how = globalUseOf(id);
  const parent = id.parent as ts.PropertyAccessExpression;
  const ok =
    how === "member"
      ? use.members === "*" || use.members?.has(parent.name.text) === true
      : use[how] === true;
  return ok ? undefined : `${id.text} is a global used in a way outside the safe list`;
}

/** A component the walk does not enter may stand only where its bare name may. */
const opaqueConcern = (
  cx: Cx,
  id: ts.Identifier,
  declarations: readonly ts.Declaration[],
): string | undefined =>
  !isBareName(id) &&
  declarations.some((one) => ts.isClassDeclaration(one) && cx.opaque(one) !== undefined)
    ? `${id.text} is a component used as more than a name: its body is not in the digest`
    : undefined;

/** An identifier that names a value: an import (held to the framework's helpers by the closure's externals), the project's own, or a global of the safe list. */
export const identifierRule: Rule = (node, cx) => {
  if (!ts.isIdentifier(node)) return null;
  if (isNamePosition(node)) return undefined;
  const { checker } = cx.project;
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
  const isAlias = symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  const target = isAlias ? checker.getAliasedSymbol(symbol) : symbol;
  const declarations = target?.declarations ?? [];
  if (isAlias || declarations.some((one) => bindsValue(cx.project, one)))
    return opaqueConcern(cx, node, declarations);
  return globalConcern(node);
};

/** Whether an expression is a root whose members are policed by name: a global, or a name the framework gives. */
export function isNamedRoot(cx: Cx, expression: ts.Expression): boolean {
  if (!ts.isIdentifier(expression)) return false;
  const symbol = cx.project.checker.getSymbolAtLocation(expression);
  return (
    (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) ||
    !(symbol?.declarations ?? []).some((one) => bindsValue(cx.project, one))
  );
}

/** Whether a member is declared in the project, outside the components the walk does not enter: its body is in the closure. */
export const isOwnMember = (cx: Cx, name: ts.Node): boolean =>
  (cx.project.checker.getSymbolAtLocation(name)?.declarations ?? []).some(
    (one) => bindsValue(cx.project, one) && !isOpaque(cx, one),
  );
