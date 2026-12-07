import ts from "typescript";
import { aliasDeclarationOf } from "../../analysis/closure-imports.js";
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
  // the name of a property access is no name read: it is told apart before
  if (ts.isPropertyAccessExpression(parent)) return "member";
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
  declarations: readonly ts.Declaration[] | undefined,
): string | undefined =>
  !isBareName(id) &&
  declarations?.some((one) => ts.isClassDeclaration(one) && cx.opaque(one) !== undefined) === true
    ? `${id.text} is a component used as more than a name: its body is not in the digest`
    : undefined;

/** The symbol an identifier stands for. */
const symbolOf = (cx: Cx, node: ts.Identifier): ts.Symbol | undefined =>
  ts.isShorthandPropertyAssignment(node.parent)
    ? cx.project.checker.getShorthandAssignmentValueSymbol(node.parent)
    : cx.project.checker.getSymbolAtLocation(node);

/** What an import is: a name, held to the framework's helpers by the closure's externals; a namespace is outside. */
function importConcern(cx: Cx, node: ts.Identifier, symbol: ts.Symbol): string | undefined {
  if (ts.isNamespaceImport(aliasDeclarationOf(symbol)))
    return `${node.text} is a namespace import: only named imports are in the subset`;
  const target = cx.project.checker.getAliasedSymbol(symbol);
  return opaqueConcern(cx, node, target.declarations);
}

/** An identifier that names a value: an import, the project's own, or a global of the safe list. */
export const identifierRule: Rule = (node, cx) => {
  if (!ts.isIdentifier(node)) return null;
  if (isNamePosition(node)) return undefined;
  const symbol = symbolOf(cx, node);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0)
    return importConcern(cx, node, symbol);
  const declarations = symbol?.declarations;
  return declarations?.some((one) => bindsValue(cx.project, one)) === true
    ? opaqueConcern(cx, node, declarations)
    : globalConcern(node);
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
