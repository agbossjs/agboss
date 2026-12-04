import ts from "typescript";
import { isErasedTypeNode } from "../../analysis/closure-entry.js";
import { frameworkCalleeName } from "../../analysis/components.js";

/**
 * Where the name of an opaque component may stand (#1467, Decision 124): a bare class in a slot of a suite or a case, or an
 * argument of a framework helper. A component's body is not in the digest, so what code does with a member of it is not either.
 */

/** The properties a bare class may be the value of: the places a case or a suite names a component. */
const SLOTS: ReadonlySet<string> = new Set([
  "start",
  "finish",
  "target",
  "agent",
  "tool",
  "server",
  "rag",
  "route",
  "judges",
  "forbidden",
  "modelProvider",
]);
const LISTS: ReadonlySet<string> = new Set(["judges", "forbidden"]);

const isTransparent = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node);

/** The expression an identifier is the value of, with the casts around it taken off, and whether it stood in a list. */
function placeOf(id: ts.Identifier): { readonly node: ts.Node; readonly inList: boolean } {
  let node: ts.Node = id;
  while (isTransparent(node.parent)) node = node.parent;
  const inList = ts.isArrayLiteralExpression(node.parent);
  if (inList) node = node.parent;
  while (isTransparent(node.parent)) node = node.parent;
  return { node, inList };
}

/** Whether a call is one of the framework's (`toolCall(Tool, …)`, `answerPause(Target, …)`): its class arguments are names. */
const isFrameworkCall = (node: ts.Node): boolean =>
  ts.isCallExpression(node) && frameworkNameOf(node) !== undefined;

const CONTAINERS = (node: ts.Node): boolean =>
  ts.isObjectLiteralExpression(node) ||
  ts.isArrayLiteralExpression(node) ||
  ts.isPropertyAssignment(node) ||
  ts.isShorthandPropertyAssignment(node) ||
  isTransparent(node);

const frameworkNameOf = (call: ts.CallExpression): string | undefined =>
  frameworkCalleeName(call.expression);

/**
 * Whether a node sits, by its place in the tree, in the options of an `@EvalSuite` or `@Judge` decorator: through object
 * literals, lists, properties and the arguments of framework helpers (`evalCase({ … })`, `toolCall(…)`), up to the decorator. A
 * property called `agent` of any other object is a name like any other, not a slot.
 */
function isAnchored(start: ts.Node): boolean {
  // a statement is where the climb ends: the loop leaves by a return, never by running out of parents
  for (let cur = start; ; cur = cur.parent) {
    const parent = cur.parent;
    if (ts.isDecorator(parent))
      return (
        ts.isCallExpression(cur) && ["EvalSuite", "Judge"].includes(frameworkNameOf(cur) ?? "")
      );
    const isHelperArgument =
      ts.isCallExpression(parent) &&
      parent.arguments.includes(cur as ts.Expression) &&
      frameworkNameOf(parent) !== undefined;
    if (!isHelperArgument && !CONTAINERS(parent)) return false;
  }
}

/** The name of the property a bare class is the value of; none when it is the value of none. */
function slotNameOf(node: ts.Node, id: ts.Identifier): string | undefined {
  const slot = node.parent;
  if (ts.isPropertyAssignment(slot) && slot.initializer === node) return slot.name.getText();
  return ts.isShorthandPropertyAssignment(slot) && slot.name === id ? id.text : undefined;
}

/** Where an identifier is no use of a component at all: a type, an import, an export specifier. */
const isErasedUse = (id: ts.Identifier): boolean =>
  ts.findAncestor(id, isErasedTypeNode) !== undefined ||
  ts.isImportSpecifier(id.parent) ||
  ts.isExportSpecifier(id.parent);

/**
 * Whether a component's name may stand where an identifier of it stands: in a type, in an import, as the value of a slot a suite
 * or a case names a component in (`start`, `agent`, `judges: [A]`), or as an argument of a framework helper. Anything else —
 * `Tool.validate(x)`, `Agent.EXPECTED`, `new Agent()` — uses what the digest does not hold.
 */
export function isBareName(id: ts.Identifier): boolean {
  if (isErasedUse(id)) return true;
  const { node, inList } = placeOf(id);
  const slot = node.parent;
  if (ts.isCallExpression(slot) && slot.arguments.includes(node as ts.Expression))
    return !inList && isFrameworkCall(slot) && isAnchored(slot);
  const name = slotNameOf(node, id);
  const isSlot = name !== undefined && SLOTS.has(name) && (!inList || LISTS.has(name));
  return isSlot && isAnchored(slot);
}
