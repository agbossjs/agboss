import ts from "typescript";
import type { SourceProject } from "./source-project.js";

/**
 * The writes in a piece of code (#1460, on the source analysis of #997): an assignment, a compound
 * assignment, `++`/`--`, a `delete`, a destructuring target, a call that changes a `Set`, `Map` or
 * array (`add`, `set`, `push`…) and `Object.assign(target, …)`. Each is told by what it writes into:
 * the root of `this.seen.x` is `this` and its member `seen`; the root of `cache.set(…)` is `cache`.
 * What the root is — a field, a module-level binding, a static field — is the caller's to decide.
 */

/** One write. */
export interface Write {
  /** What the written expression starts from: `this` or an identifier. */
  readonly root: ts.ThisExpression | ts.Identifier;
  /** The property of the root written into (`this.seen` → `seen`); undefined when the root itself is rebound. */
  readonly member: string | undefined;
  /** Where it is written. */
  readonly node: ts.Node;
}

/** The methods that change a collection in place. */
const MUTATORS: ReadonlySet<string> = new Set([
  "add",
  "set",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);

const COLLECTIONS: ReadonlySet<string> = new Set(["Set", "Map", "WeakSet", "WeakMap", "Array"]);

/** Whether `expression` is a collection the language's library defines. */
function isCollection(project: SourceProject, expression: ts.Expression): boolean {
  const type = project.checker.getNonNullableType(project.checker.getTypeAtLocation(expression));
  const name = type.getSymbol()?.getName();
  return name !== undefined && COLLECTIONS.has(name);
}

/** What a destructuring pattern, or a plain target, writes. */
function targetsOf(target: ts.Node): readonly ts.Node[] {
  if (ts.isArrayLiteralExpression(target)) return target.elements.flatMap(targetsOf);
  if (ts.isObjectLiteralExpression(target))
    return target.properties.flatMap((one) => {
      if (ts.isShorthandPropertyAssignment(one)) return [one.name];
      return ts.isPropertyAssignment(one) || ts.isSpreadAssignment(one)
        ? targetsOf(ts.isPropertyAssignment(one) ? one.initializer : one.expression)
        : [];
    });
  if (ts.isSpreadElement(target)) return targetsOf(target.expression);
  if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    return targetsOf(target.left);
  return [target];
}

/** The root and the member of a written expression; undefined when it does not start from `this` or a name. */
function rootOf(target: ts.Node): Pick<Write, "root" | "member"> | undefined {
  let member: string | undefined;
  let current: ts.Node = target;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current)
    )
      current = current.expression;
    else if (ts.isPropertyAccessExpression(current)) {
      member = current.name.text;
      current = current.expression;
    } else if (ts.isElementAccessExpression(current)) {
      member = ts.isStringLiteralLike(current.argumentExpression)
        ? current.argumentExpression.text
        : "[]";
      current = current.expression;
    } else break;
  }
  return current.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(current)
    ? { root: current as ts.ThisExpression | ts.Identifier, member }
    : undefined;
}

const loopTargets = (node: ts.ForOfStatement | ts.ForInStatement): readonly ts.Node[] =>
  ts.isVariableDeclarationList(node.initializer) ? [] : targetsOf(node.initializer);

const isAssignment = (node: ts.BinaryExpression): boolean =>
  node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

const isStep = (node: ts.PrefixUnaryExpression | ts.PostfixUnaryExpression): boolean =>
  node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken;

/** The expressions a node writes into, directly (not its children's). */
function writtenBy(project: SourceProject, node: ts.Node): readonly ts.Node[] {
  if (ts.isBinaryExpression(node)) return isAssignment(node) ? targetsOf(node.left) : [];
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    return isStep(node) ? [node.operand] : [];
  if (ts.isDeleteExpression(node)) return [node.expression];
  if (ts.isForOfStatement(node) || ts.isForInStatement(node)) return loopTargets(node);
  return ts.isCallExpression(node) ? mutated(project, node) : [];
}

/** What a call changes in place: a collection it is called on, the first argument of `Object.assign`. */
function mutated(project: SourceProject, call: ts.CallExpression): readonly ts.Node[] {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return [];
  if (
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Object" &&
    callee.name.text === "assign"
  )
    return call.arguments.slice(0, 1);
  return MUTATORS.has(callee.name.text) && isCollection(project, callee.expression)
    ? [callee.expression]
    : [];
}

const WRITES = new WeakMap<SourceProject, Map<ts.Node, readonly Write[]>>();

/**
 * Every write in `node` and its descendants, in the order written; `skip` names the nodes whose
 * insides are left out (a nested function has a `this` of its own).
 */
export function writesIn(
  project: SourceProject,
  node: ts.Node,
  skip?: (node: ts.Node) => boolean,
): readonly Write[] {
  if (skip === undefined) {
    const cached = WRITES.get(project)?.get(node);
    if (cached !== undefined) return cached;
  }
  const found: Write[] = [];
  const visit = (current: ts.Node): void => {
    if (skip?.(current) === true) return;
    for (const target of writtenBy(project, current)) {
      const root = rootOf(target);
      if (root !== undefined) found.push({ ...root, node: current });
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  if (skip === undefined) {
    let byNode = WRITES.get(project);
    if (byNode === undefined) {
      byNode = new Map();
      WRITES.set(project, byNode);
    }
    byNode.set(node, found);
  }
  return found;
}
