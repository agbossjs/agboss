import ts from "typescript";
import { refuse, type Walk } from "./closure-walk.js";

/**
 * What a walk refuses to vouch for, beyond a module it cannot follow (#1467): a component's body that code reads, and the ambient
 * reach of the network. A digest is made of text; what a component's member does, or what a server answers, is not in it.
 */

/**
 * The globals a closure may not reach (deny by default): the network, a way to run code made of a string, a way to reach another
 * global by a computed name, the process. Each is the external `global#<name>`; none of them is in the text of a digest.
 */
const DENIED_GLOBALS: ReadonlySet<string> = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "importScripts",
  "Worker",
  "SharedWorker",
  "WebAssembly",
  "Reflect",
  "eval",
  "process",
  "Deno",
  "Bun",
  "require",
]);

/** The objects that hold the globals: only a property of the safe list may be read through them, never by a computed name. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["globalThis", "global", "window", "self"]);

const SAFE_PROPERTIES: ReadonlySet<string> = new Set([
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
  "Promise",
  "Error",
  "RegExp",
  "Intl",
  "console",
  "structuredClone",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "AbortController",
  "setTimeout",
  "clearTimeout",
  "queueMicrotask",
  "isNaN",
  "parseInt",
  "parseFloat",
]);

/** Whether an identifier names a property (`x.fetch`, `{ fetch: 1 }`), not a variable. */
const isPropertyName = (id: ts.Identifier): boolean =>
  (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) ||
  (ts.isPropertyAssignment(id.parent) && id.parent.name === id) ||
  (ts.isBindingElement(id.parent) && id.parent.propertyName === id) ||
  ts.isMethodDeclaration(id.parent) ||
  ts.isPropertyDeclaration(id.parent);

/** `new Function(…)` and `Function(…)`: code made of a string. */
const isFunctionConstructor = (id: ts.Identifier): boolean =>
  id.text === "Function" &&
  (ts.isNewExpression(id.parent) || ts.isCallExpression(id.parent)) &&
  id.parent.expression === id;

/** Whether a global object is used otherwise than to read a property of the safe list. */
const isUnsafeGlobalUse = (id: ts.Identifier): boolean =>
  !(
    ts.isPropertyAccessExpression(id.parent) &&
    id.parent.expression === id &&
    SAFE_PROPERTIES.has(id.parent.name.text)
  );

/** A global the identifier names that a closure may not reach, as an external line; none for any other identifier. */
export function ambientGlobalOf(
  walk: Walk,
  id: ts.Identifier,
  declarations: readonly ts.Declaration[],
): string | undefined {
  if (isPropertyName(id)) return undefined;
  const own = declarations.some((one) => walk.project.pathOf(one.getSourceFile()) !== undefined);
  if (own) return undefined;
  // `require("./x")` is a module the walk follows (a computed argument is its own refusal); any other use of `require` is not
  const isRequireCall = id.text === "require" && ts.isCallExpression(id.parent);
  const denied =
    (DENIED_GLOBALS.has(id.text) && !isRequireCall) ||
    isFunctionConstructor(id) ||
    (GLOBAL_OBJECTS.has(id.text) && isUnsafeGlobalUse(id));
  return denied ? `global#${id.text}` : undefined;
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
