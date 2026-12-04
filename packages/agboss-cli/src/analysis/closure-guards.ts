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

/** Whether an identifier stands in a type: erased, it runs nothing. */
const isInType = (id: ts.Identifier): boolean =>
  ts.findAncestor(id, (one) => ts.isTypeNode(one) && !isExtendsOfClass(one)) !== undefined;

/** `class A extends B`: the one place a node the compiler calls a type is an expression that runs. */
const isExtendsOfClass = (node: ts.Node): boolean =>
  ts.isExpressionWithTypeArguments(node) &&
  ts.isHeritageClause(node.parent) &&
  node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
  ts.isClassLike(node.parent.parent);

/** Whether a declaration binds a value at run time: one of the project's own, not ambient (`declare const fetch`), not a type, not a signature with no body. */
function bindsValue(walk: Walk, declaration: ts.Declaration): boolean {
  if (walk.project.pathOf(declaration.getSourceFile()) === undefined) return false;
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
  const name = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  return name !== undefined && REFLECTIVE.has(name) ? `global#.${name}` : undefined;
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
