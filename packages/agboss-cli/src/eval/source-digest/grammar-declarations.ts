import ts from "typescript";
import { frameworkDecoratorName } from "../../analysis/components.js";
import type { Rule } from "./grammar-context.js";
import { RESERVED } from "./grammar-names.js";

/** The rules of the declarations: what a variable, a function, a class, a decorator, a key may be. */

/** The name a key says when it is written out: an identifier, a string or a number; none for a computed key. */
function writtenKey(name: ts.Node | undefined): string | undefined {
  return name !== undefined &&
    (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    ? name.text
    : undefined;
}

export const variableRule: Rule = (node) => {
  if (ts.isVariableDeclarationList(node))
    return (node.flags & ts.NodeFlags.Using) === 0 ? undefined : "a using declaration";
  // a binding pattern of a parameter reads what a call gives; one of a declaration may take apart a framework value
  return ts.isVariableDeclaration(node) && !ts.isIdentifier(node.name)
    ? "a declaration that destructures"
    : null;
};

/** A parameter or a member of a class with a type annotation. */
const isTypedMember = (node: ts.Node): boolean =>
  (ts.isParameter(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isAccessor(node)) &&
  node.type !== undefined;

/** Under `emitDecoratorMetadata` the type annotations of a decorated class are values at run time, not erased. */
export const metadataRule: Rule = (node, cx) => {
  if (cx.project.options.emitDecoratorMetadata !== true) return null;
  const owner = isTypedMember(node) ? ts.findAncestor(node, ts.isClassDeclaration) : undefined;
  return owner !== undefined && (ts.getDecorators(owner)?.length ?? 0) > 0
    ? "a type annotation of a decorated class: emitDecoratorMetadata makes it a value at run time"
    : null;
};

export const functionRule: Rule = (node) =>
  ts.isFunctionDeclaration(node)
    ? node.asteriskToken === undefined && node.body !== undefined
      ? undefined
      : "a generator or a signature"
    : null;

export const heritageRule: Rule = (node) =>
  ts.isExpressionWithTypeArguments(node)
    ? ts.isIdentifier(node.expression)
      ? undefined
      : "a base class that is computed"
    : null;

export const exportRule: Rule = (node) =>
  ts.isExportAssignment(node) ? (node.isExportEquals === true ? "export =" : undefined) : null;

/** The declarations that need no look beyond their kind. */
export const plainDeclarationRule: Rule = (node) =>
  ts.isVariableDeclaration(node) || ts.isClassDeclaration(node) ? undefined : null;

const ALLOWED_DECORATORS: ReadonlySet<string> = new Set(["EvalSuite", "Judge", "Injectable"]);

/** Whether a decorator is called with at most one argument, an object literal. */
const hasObjectArgument = (call: ts.CallExpression): boolean =>
  call.arguments.length === 0 ||
  (call.arguments.length === 1 && ts.isObjectLiteralExpression(call.arguments[0] as ts.Node));

/** Whether a decorator is one of the framework's, on a class, called with at most an object literal. */
function isDecoratorOk(node: ts.Decorator): boolean {
  const call = ts.isCallExpression(node.expression) ? node.expression : undefined;
  return (
    ts.isClassDeclaration(node.parent) &&
    call !== undefined &&
    ts.isIdentifier(call.expression) &&
    ALLOWED_DECORATORS.has(frameworkDecoratorName(node) ?? "") &&
    hasObjectArgument(call)
  );
}

export const decoratorRule: Rule = (node) =>
  ts.isDecorator(node)
    ? isDecoratorOk(node)
      ? undefined
      : "a decorator that is not @EvalSuite, @Judge or @Injectable of the framework, called with an object literal"
    : null;

/** A key (of a property, a method, an accessor, a binding) that is no reserved name. */
/** The nodes that carry a key. */
const isKeyed = (node: ts.Node): node is ts.NamedDeclaration =>
  ts.isPropertyAssignment(node) ||
  ts.isShorthandPropertyAssignment(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isPropertyDeclaration(node) ||
  ts.isAccessor(node) ||
  ts.isBindingElement(node);

export const keyedRule: Rule = (node) => {
  if (!isKeyed(node)) return null;
  const key = ts.isBindingElement(node) ? (node.propertyName ?? node.name) : node.name;
  const text = writtenKey(key);
  return text !== undefined && RESERVED.has(text) ? `${text} is a reserved key` : undefined;
};
