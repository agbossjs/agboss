import ts from "typescript";
import type { SourceProject } from "../source-project.js";
import { decoratorNamed, literalOf, optionsOf } from "./declared.js";
import { WRITING, type Effect } from "./model.js";

/**
 * Static `toolEffects` analysis of `@McpServer` declarations (#1459, Decision 146 item 2): resolves
 * inline and `const` shorthand `tools` / `toolEffects` object literals, classifies all-reads vs
 * mixed vs all-writes servers, and resolves literal `this.mcp.call("<tool>", …)` names fail-closed.
 */

export interface McpServerInfo {
  readonly serverEffect: Effect;
  readonly toolEffects: ReadonlyMap<string, Effect>;
  /** `true` when `toolEffects` has a spread, computed key or non-literal value. */
  readonly hasOpaqueOverride: boolean;
  readonly effectiveOverall: Effect;
  readonly isMixed: boolean;
}

/** Strips parentheses and TypeScript type assertions (`as const`, `satisfies …`). */
export function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  )
    current = current.expression;
  return current;
}

/** The expression assigned to property `name` (`name: expr` or shorthand `name`). */
function initializerOfProperty(
  literal: ts.ObjectLiteralExpression | undefined,
  name: string,
): ts.Expression | undefined {
  for (const prop of literal?.properties ?? []) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText() === name) return prop.initializer;
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) return prop.name;
  }
  return undefined;
}

/** Follows an identifier to its `const` variable initializer in the project, when available. */
function followConstObject(
  project: SourceProject | undefined,
  identifier: ts.Identifier,
): ts.ObjectLiteralExpression | undefined {
  if (project === undefined) return undefined;
  const found = project.checker.getSymbolAtLocation(identifier);
  if (found === undefined) return undefined;
  const symbol =
    found.flags & ts.SymbolFlags.Alias ? project.checker.getAliasedSymbol(found) : found;
  const decl = symbol.declarations?.[0];
  if (decl === undefined || !ts.isVariableDeclaration(decl) || decl.initializer === undefined)
    return undefined;
  const flags = ts.getCombinedNodeFlags(decl);
  if ((flags & ts.NodeFlags.Const) === 0) return undefined;
  const init = unwrapExpression(decl.initializer);
  return ts.isObjectLiteralExpression(init) ? init : undefined;
}

/** Resolves an inline or `const`-referenced object literal; `undefined` when dynamic. */
function resolveObjectLiteral(
  project: SourceProject | undefined,
  expression: ts.Expression | undefined,
): ts.ObjectLiteralExpression | undefined {
  if (expression === undefined) return undefined;
  const unwrapped = unwrapExpression(expression);
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
  return ts.isIdentifier(unwrapped) ? followConstObject(project, unwrapped) : undefined;
}

function staticKeyOf(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return undefined;
}

function parseToolEffects(
  project: SourceProject | undefined,
  opts: ts.ObjectLiteralExpression | undefined,
): { readonly map: ReadonlyMap<string, Effect>; readonly opaque: boolean } {
  const raw = initializerOfProperty(opts, "toolEffects");
  if (raw === undefined) return { map: new Map(), opaque: false };
  const obj = resolveObjectLiteral(project, raw);
  if (obj === undefined) return { map: new Map(), opaque: true };
  const map = new Map<string, Effect>();
  let opaque = false;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      opaque = true;
      continue;
    }
    const key = staticKeyOf(prop.name);
    const val = unwrapExpression(prop.initializer);
    if (key === undefined || !ts.isStringLiteralLike(val)) opaque = true;
    else map.set(key, val.text as Effect);
  }
  return { map, opaque };
}

/** Closed list of declared tool names when `tools` is a static non-empty object literal; `undefined` otherwise. */
function parseClosedTools(
  project: SourceProject | undefined,
  opts: ts.ObjectLiteralExpression | undefined,
): readonly string[] | undefined {
  const obj = resolveObjectLiteral(project, initializerOfProperty(opts, "tools"));
  if (obj === undefined || obj.properties.length === 0) return undefined;
  const names: string[] = [];
  for (const prop of obj.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      names.push(prop.name.text);
      continue;
    }
    if (!ts.isPropertyAssignment(prop) && !ts.isMethodDeclaration(prop)) return undefined;
    const key = staticKeyOf(prop.name);
    if (key === undefined) return undefined;
    names.push(key);
  }
  return names;
}

/** Extracts static `@McpServer` effect metadata; `undefined` when `node` has no `@McpServer`. */
export function mcpServerOf(
  project: SourceProject | undefined,
  node: ts.ClassDeclaration,
): McpServerInfo | undefined {
  const decorator = decoratorNamed(node, "McpServer");
  if (decorator === undefined) return undefined;
  const opts = optionsOf(decorator);
  const serverEffect = (literalOf(opts, "effect") ?? "writes-external") as Effect;
  const { map: toolEffects, opaque: hasOpaqueOverride } = parseToolEffects(project, opts);
  const closedTools = parseClosedTools(project, opts);
  const effective: readonly Effect[] =
    closedTools !== undefined && !hasOpaqueOverride
      ? closedTools.map((name) => toolEffects.get(name) ?? serverEffect)
      : [
          serverEffect,
          ...toolEffects.values(),
          ...(hasOpaqueOverride ? (["writes-external"] as const) : []),
        ];
  const firstWrite = effective.find((one) => WRITING.has(one));
  if (firstWrite === undefined) {
    return {
      serverEffect,
      toolEffects,
      hasOpaqueOverride,
      effectiveOverall: serverEffect === "pure" ? "pure" : "reads",
      isMixed: false,
    };
  }
  const hasRead = effective.some((one) => !WRITING.has(one));
  return {
    serverEffect,
    toolEffects,
    hasOpaqueOverride,
    effectiveOverall: effective.includes("writes-external") ? "writes-external" : firstWrite,
    isMixed: hasRead && !hasOpaqueOverride,
  };
}

/** Resolves `this.mcp.call(arg0, …)` to the tool's `Effect`, or `"dynamic"` when non-literal on a server that may write. */
export function mcpCallEffect(mcp: McpServerInfo, call: ts.CallExpression): Effect | "dynamic" {
  const first = call.arguments[0];
  if (!mcp.hasOpaqueOverride && first !== undefined && ts.isStringLiteralLike(first))
    return mcp.toolEffects.get(first.text) ?? mcp.serverEffect;
  if (!WRITING.has(mcp.effectiveOverall) && !mcp.hasOpaqueOverride) return mcp.effectiveOverall;
  return "dynamic";
}
