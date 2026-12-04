import ts from "typescript";

/**
 * What a closure of a sourced item may not do by name or by form (#1467): reach the prototype chain and the descriptors of an
 * object (`x.constructor` is the way to `Function`), and the forms of syntax whose meaning is not in their text.
 */

/** The properties that reach the prototype chain and the descriptors of what they are read from: reflection, which a text of code does not bound. */
const REFLECTIVE: ReadonlySet<string> = new Set([
  "constructor",
  "__proto__",
  "getPrototypeOf",
  "setPrototypeOf",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "defineProperty",
  "defineProperties",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

/** The wrappers TypeScript lets stand around an expression and erases: they change nothing of what it is. */
const isWrapper = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isTypeAssertionExpression(node);

/** Whether a node is one of the shapes that hold an assignment target inside a literal. */
const isPatternPart = (parent: ts.Node, child: ts.Node): boolean =>
  isWrapper(parent) ||
  ts.isObjectLiteralExpression(parent) ||
  ts.isArrayLiteralExpression(parent) ||
  ts.isSpreadAssignment(parent) ||
  ts.isSpreadElement(parent) ||
  ts.isShorthandPropertyAssignment(parent) ||
  (ts.isPropertyAssignment(parent) && parent.initializer === child);

/** Whether a literal stands where a value is assigned to it: the left of `=`, a `for … of` or `for … in` target, or inside one. */
function isAssignmentTarget(literal: ts.Node): boolean {
  // a statement is where the climb ends: the loop leaves by a return, never by running out of parents
  for (let cur: ts.Node = literal; ; cur = cur.parent) {
    const parent = cur.parent;
    if (ts.isBinaryExpression(parent))
      return parent.left === cur && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent))
      return parent.initializer === cur;
    if (!isPatternPart(parent, cur)) return false;
  }
}

/**
 * The key of a property of an object literal, fail closed: whether the literal is an assignment pattern (`({ name } = x)`) or a
 * value cannot be told through every wrapper TypeScript lets stand around it, so a reflective key in any object literal is a read.
 */
function patternKeyOf(node: ts.Node): ts.Node | undefined {
  return ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)
    ? node.name
    : undefined;
}

/** The name a key says: an identifier, a string, a computed key that is a literal. */
function writtenName(key: ts.Node): string | undefined {
  const written = ts.isComputedPropertyName(key) ? key.expression : key;
  return ts.isIdentifier(written) || ts.isStringLiteralLike(written) ? written.text : undefined;
}

/** The name a node reads from an object: `x.name`, `x["name"]`, `{ name } = x`, `{ name: y } = x`. */
function reflectiveNameOf(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node))
    return ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent))
    return writtenName(node.propertyName ?? node.name);
  const key = patternKeyOf(node);
  return key === undefined ? undefined : writtenName(key);
}

/** `x.constructor`, `x["__proto__"]`, `Object.getPrototypeOf`…: a reflective read, as an external line. */
export function reflectiveAccessOf(node: ts.Node): string | undefined {
  const name = reflectiveNameOf(node);
  return name !== undefined && REFLECTIVE.has(name) ? `global#.${name}` : undefined;
}

/** A key that is written out: a string, a number, a template with no hole. */
const isLiteralKey = (key: ts.Node): boolean =>
  ts.isStringLiteralLike(key) || ts.isNumericLiteral(key);

/** A key that is computed: `[k]` where `k` is no literal. */
const isComputedKey = (key: ts.Node | undefined): boolean =>
  key !== undefined && ts.isComputedPropertyName(key) && !isLiteralKey(key.expression);

/**
 * The forms of syntax whose meaning is not in their text, which a closure of a sourced item does not take: an element access or a
 * destructured key that is computed (`x[k]`, `{ [k]: y } = x` can name `constructor`), `import.meta` (where the file is), and
 * `with` (which rebinds every name).
 */
export function structuralConcernOf(node: ts.Node): string | undefined {
  if (ts.isElementAccessExpression(node) && !isLiteralKey(node.argumentExpression))
    return "an element access with a key that is computed: the name it reads is not in the text";
  if (
    ts.isBindingElement(node) &&
    ts.isObjectBindingPattern(node.parent) &&
    isComputedKey(node.propertyName)
  )
    return "a destructuring with a key that is computed: the name it reads is not in the text";
  if (ts.isPropertyAssignment(node) && isComputedKey(node.name) && isAssignmentTarget(node.parent))
    return "an assignment pattern with a key that is computed: the name it reads is not in the text";
  return formConcernOf(node);
}

/** `import.meta` and `with`: forms that depend on where the file is, or rebind every name. */
function formConcernOf(node: ts.Node): string | undefined {
  if (ts.isMetaProperty(node)) return "import.meta: it says where the file is, not what it holds";
  if (ts.isWithStatement(node)) return "a with statement: it rebinds every name that follows";
  return undefined;
}
