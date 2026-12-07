import ts from "typescript";
import { frameworkCalleeName } from "../../analysis/components.js";
import { isNamedRoot, isOwnMember } from "./grammar-identifier.js";
import { isBuiltInReceiver, isOpaque, type Rule } from "./grammar-context.js";
import { OPERATORS, PREFIXES } from "./grammar-kinds.js";
import { PURE_METHODS, RESERVED } from "./grammar-names.js";
import { FRAMEWORK_NAMES } from "./framework-names.js";

/** The rules of the expressions: what may be read, called, made and computed. */

/** A property read by a written name: not one that reaches the prototype chain, not a member of a component, not a name the framework does not give. */
export const propertyAccessRule: Rule = (node, cx) => {
  if (!ts.isPropertyAccessExpression(node)) return null;
  const name = node.name;
  if (!ts.isIdentifier(name)) return "a private name";
  if (RESERVED.has(name.text)) return `${name.text} reaches the prototype chain`;
  const members = cx.project.checker.getSymbolAtLocation(name)?.declarations ?? [];
  if (
    node.expression.kind !== ts.SyntaxKind.ThisKeyword &&
    members.some((one) => isOpaque(cx, one))
  )
    return `${name.text} is a member of a component: its body is not in the digest`;
  const named = frameworkCalleeName(node);
  return named !== undefined && !FRAMEWORK_NAMES.has(named)
    ? `${named} is not a helper of the framework's public eval API`
    : undefined;
};

/** A call: to an own function, a helper of the framework, a pure method of a built-in, `super`; never to the result of a call or any other shape. */
export const callRule: Rule = (node, cx) => {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (callee.kind === ts.SyntaxKind.SuperKeyword || ts.isIdentifier(callee)) return undefined;
  const isMethod =
    ts.isPropertyAccessExpression(callee) &&
    ((PURE_METHODS.has(callee.name.text) && isBuiltInReceiver(cx, callee.expression)) ||
      isNamedRoot(cx, callee.expression) ||
      callee.expression.kind === ts.SyntaxKind.ThisKeyword ||
      isOwnMember(cx, callee.name));
  return isMethod
    ? undefined
    : "the callee is not an own function, a helper of the framework or a pure method of a built-in";
};

export const newRule: Rule = (node) =>
  ts.isNewExpression(node)
    ? ts.isIdentifier(node.expression)
      ? undefined
      : "only an own class or a global is made"
    : null;

/** An element access by a number that is written out: an index of an array. A name is read as a property. */
export const elementAccessRule: Rule = (node) =>
  ts.isElementAccessExpression(node)
    ? ts.isNumericLiteral(node.argumentExpression)
      ? undefined
      : "the key is not a written number"
    : null;

export const operatorRule: Rule = (node) => {
  if (ts.isBinaryExpression(node))
    return OPERATORS.has(node.operatorToken.kind)
      ? undefined
      : "an operator that assigns or sequences";
  if (ts.isPrefixUnaryExpression(node))
    return PREFIXES.has(node.operator) ? undefined : "an operator that assigns";
  return null;
};

/** `this` stands in a class's member, `super` where a class extends. */
export const selfRule: Rule = (node) => {
  if (node.kind !== ts.SyntaxKind.ThisKeyword && node.kind !== ts.SyntaxKind.SuperKeyword)
    return null;
  // an arrow has the `this` of the code around it; a function declaration has one of its own
  const holder = ts.findAncestor(node, (one) =>
    ts.isClassLike(one) ? true : ts.isFunctionDeclaration(one) ? "quit" : false,
  );
  return holder === undefined ? "outside a class" : undefined;
};
