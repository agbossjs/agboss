import ts from "typescript";
import { refuse, type Walk } from "./closure-walk.js";

/**
 * What a walk refuses to vouch for, beyond a module it cannot follow (#1467): a component's body that code reads, and the ambient
 * reach of the network. A digest is made of text; what a component's member does, or what a server answers, is not in it.
 */

/**
 * The globals a closure may use: an allowlist. A free identifier — one no declaration of the project binds and no import brings —
 * is a global of the runtime, and a global that is not listed here (`process`, `fetch`, `Reflect`, `eval`, `Function`,
 * `require` as a value, `__dirname`…) reaches what no digest of text holds: the network, a file, another global by a computed
 * name, code made of a string. It is the external `global#<name>`, and the closure is not vouched for.
 */
const SAFE_GLOBALS: ReadonlySet<string> = new Set([
  "undefined",
  "NaN",
  "Infinity",
  "arguments",
  "Array",
  "Object",
  "JSON",
  "Math",
  "Date",
  "Number",
  "String",
  "Boolean",
  "Symbol",
  "BigInt",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "Promise",
  "Proxy",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "RegExp",
  "Intl",
  "ArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "Buffer",
  "console",
  "structuredClone",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "AbortController",
  "AbortSignal",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "isNaN",
  "isFinite",
  "parseInt",
  "parseFloat",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
]);

/** The objects that hold the globals: only a property of the safe list may be read through them, never by a computed name. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["globalThis", "global", "window", "self"]);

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

/** Whether an identifier is a member's name: `x.fetch`, `{ fetch: 1 }`, `const { fetch: f } = o`, a method, a property. */
const isMemberName = (id: ts.Identifier): boolean =>
  (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) ||
  (ts.isPropertyAssignment(id.parent) && id.parent.name === id) ||
  (ts.isBindingElement(id.parent) && id.parent.propertyName === id) ||
  ts.isMethodDeclaration(id.parent) ||
  ts.isPropertyDeclaration(id.parent);

/** Whether a node gives the name an identifier is: a variable, a parameter, a function, a class, an interface… (a shorthand `{ fetch }` is a use). */
const isDeclaredName = (id: ts.Identifier): boolean =>
  (id.parent as { name?: ts.Node }).name === id && !ts.isShorthandPropertyAssignment(id.parent);

/** Whether an identifier is no use of a variable: a member's name, a label, or the name a declaration gives. */
const isPropertyName = (id: ts.Identifier): boolean =>
  isMemberName(id) ||
  ts.isLabeledStatement(id.parent) ||
  ts.isBreakStatement(id.parent) ||
  ts.isContinueStatement(id.parent) ||
  isDeclaredName(id);

/**
 * Whether a node is a type that is erased and runs nothing. `ExpressionWithTypeArguments` is a type only in a heritage clause
 * that is not a class's `extends`: anywhere else it is an instantiation expression (`Function<string>`), a value.
 */
export const isErasedTypeNode = (node: ts.Node): boolean =>
  ts.isTypeNode(node) &&
  !(
    ts.isExpressionWithTypeArguments(node) &&
    (!ts.isHeritageClause(node.parent) ||
      (node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent)))
  );

/** Whether an identifier stands in a type: erased, it runs nothing. */
const isInType = (id: ts.Identifier): boolean =>
  ts.findAncestor(id, isErasedTypeNode) !== undefined;

/** Whether a declaration binds a value at run time: one of the project's own, not ambient (`declare const fetch`), not a type, not a signature with no body. */
function bindsValue(walk: Walk, declaration: ts.Declaration): boolean {
  const source = declaration.getSourceFile();
  // a script's top level is the global scope, and what it declares is no module's own binding
  if (walk.project.pathOf(source) === undefined || !ts.isExternalModule(source)) return false;
  const isAmbient = ts.findAncestor(
    declaration,
    (one) =>
      ts.canHaveModifiers(one) &&
      (ts.getModifiers(one)?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword) ?? false),
  );
  if (isAmbient !== undefined) return false;
  if (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration))
    return false;
  return !(ts.isFunctionLike(declaration) && !("body" in declaration && declaration.body));
}

/** Whether a global object is used otherwise than to read a property of the safe list. */
const isUnsafeGlobalUse = (id: ts.Identifier): boolean =>
  !(
    ts.isPropertyAccessExpression(id.parent) &&
    id.parent.expression === id &&
    SAFE_GLOBALS.has(id.parent.name.text)
  );

/** A free identifier that is not a safe global: `require` stands only as the callee of a call (a module the walk follows). */
function isUnsafeFree(id: ts.Identifier): boolean {
  if (GLOBAL_OBJECTS.has(id.text)) return isUnsafeGlobalUse(id);
  if (id.text === "require")
    return !(ts.isCallExpression(id.parent) && id.parent.expression === id);
  return !SAFE_GLOBALS.has(id.text);
}

/** A global the identifier names that a closure may not reach, as an external line; none for any other identifier. */
export function ambientGlobalOf(
  walk: Walk,
  id: ts.Identifier,
  symbol: ts.Symbol | undefined,
  declarations: readonly ts.Declaration[],
): string | undefined {
  if (isPropertyName(id) || isInType(id)) return undefined;
  // an import brings its own name: the module is an external of its own
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) return undefined;
  if (declarations.some((one) => bindsValue(walk, one))) return undefined;
  return isUnsafeFree(id) ? `global#${id.text}` : undefined;
}

/** `x.constructor`, `x["__proto__"]`, `Object.getPrototypeOf`…: a reflective read, as an external line. */
export function reflectiveAccessOf(node: ts.Node): string | undefined {
  const name = reflectiveNameOf(node);
  return name !== undefined && REFLECTIVE.has(name) ? `global#.${name}` : undefined;
}

/** The name a node reads from an object: `x.name`, `x["name"]`, `{ name } = x`, `{ name: y } = x`. */
function reflectiveNameOf(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node))
    return ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const key = node.propertyName ?? node.name;
    const written = ts.isComputedPropertyName(key) ? key.expression : key;
    return ts.isIdentifier(written) || ts.isStringLiteralLike(written) ? written.text : undefined;
  }
  return undefined;
}

/** A key that is written out: a string, a number, a template with no hole. */
const isLiteralKey = (key: ts.Node): boolean =>
  ts.isStringLiteralLike(key) || ts.isNumericLiteral(key);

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
    node.propertyName !== undefined &&
    ts.isComputedPropertyName(node.propertyName) &&
    !isLiteralKey(node.propertyName.expression)
  )
    return "a destructuring with a key that is computed: the name it reads is not in the text";
  if (ts.isMetaProperty(node)) return "import.meta: it says where the file is, not what it holds";
  if (ts.isWithStatement(node)) return "a with statement: it rebinds every name that follows";
  return undefined;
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
