import ts from "typescript";
import { frameworkDecoratorName, frameworkImportOf, type SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { mcpServerOf } from "./mcp.js";
import type { Effect } from "./model.js";

/**
 * What the project's classes and tokens say they do (decisions 31 & 41), told from the decorator's
 * literal — never run — and what a component's `deps` name.
 */

/** The object literal a decorator call is given; none for a decorator with no literal. */
export function optionsOf(
  decorator: ts.Decorator | undefined,
): ts.ObjectLiteralExpression | undefined {
  const call = decorator?.expression;
  const arg = call !== undefined && ts.isCallExpression(call) ? call.arguments[0] : undefined;
  return arg !== undefined && ts.isObjectLiteralExpression(arg) ? arg : undefined;
}

/** The property of an object literal by name. */
export const propertyOf = (
  literal: ts.ObjectLiteralExpression | undefined,
  name: string,
): ts.PropertyAssignment | undefined =>
  literal?.properties.find(
    (one): one is ts.PropertyAssignment =>
      ts.isPropertyAssignment(one) && one.name.getText() === name,
  );

/** The string a property's literal says; undefined when absent or computed. */
export function literalOf(
  literal: ts.ObjectLiteralExpression | undefined,
  name: string,
): string | undefined {
  const value = propertyOf(literal, name)?.initializer;
  return value !== undefined && ts.isStringLiteralLike(value) ? value.text : undefined;
}

/** The decorator of a class that is the framework's `name`; undefined for none. */
export const decoratorNamed = (
  declaration: ts.ClassDeclaration,
  name: string,
): ts.Decorator | undefined =>
  (ts.getDecorators(declaration) ?? []).find((one) => frameworkDecoratorName(one) === name);

/** What a service or a port class says: its `effect` literal, or the default of an MCP server or an A2A agent. */
function classEffect(node: ts.ClassDeclaration, project?: SourceProject): Effect | undefined {
  for (const name of ["Injectable", "Port"]) {
    const said = literalOf(optionsOf(decoratorNamed(node, name)), "effect");
    if (said !== undefined) return said as Effect;
  }
  const mcp = mcpServerOf(project, node);
  if (mcp !== undefined) return mcp.effectiveOverall;
  const a2a = decoratorNamed(node, "A2AAgent");
  if (a2a !== undefined)
    return (literalOf(optionsOf(a2a), "effect") ?? "writes-external") as Effect;
  return undefined;
}

/** What a `new InjectionToken(description, { effect })` says. */
function tokenEffect(node: ts.VariableDeclaration): Effect | undefined {
  const made = node.initializer;
  if (made === undefined || !ts.isNewExpression(made)) return undefined;
  if (made.expression.getText() !== "InjectionToken") return undefined;
  const options = made.arguments?.[1];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return undefined;
  return literalOf(options, "effect") as Effect | undefined;
}

/** What the project's class or token says it does; undefined: it says nothing. */
export function statedEffect(node: ts.Node, project?: SourceProject): Effect | undefined {
  if (ts.isClassDeclaration(node)) return classEffect(node, project);
  return ts.isVariableDeclaration(node) ? tokenEffect(node) : undefined;
}

/** What a `deps` entry is: a project declaration, a framework name, or a third-party package's. */
export type Dep =
  | { readonly kind: "project"; readonly declaration: ts.Declaration; readonly name: string }
  | { readonly kind: "framework"; readonly name: string }
  | { readonly kind: "package"; readonly name: string };

/** The dependency an identifier names, told by where it is declared. */
export function depOf(project: SourceProject, expression: ts.Expression): Dep | undefined {
  if (!ts.isIdentifier(expression)) return undefined;
  const framework = frameworkImportOf(expression.getSourceFile(), expression.text);
  if (framework !== undefined) return { kind: "framework", name: framework };
  const { checker } = project;
  const found = checker.getSymbolAtLocation(expression);
  if (found === undefined) return undefined;
  const symbol = found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found;
  const declaration = symbol.declarations?.[0];
  const isOwn =
    declaration !== undefined && project.pathOf(declaration.getSourceFile()) !== undefined;
  return isOwn
    ? { kind: "project", declaration, name: expression.text }
    : { kind: "package", name: expression.text };
}

/** The entries of a decorator's `deps: [...]`, as dependencies. */
export function depsOf(project: SourceProject, component: SourceComponent): readonly Dep[] {
  const deps = propertyOf(optionsOf(component.decoratorNode), "deps")?.initializer;
  if (deps === undefined || !ts.isArrayLiteralExpression(deps)) return [];
  return deps.elements.flatMap((one) => depOf(project, one) ?? []);
}

/** Whether a component's decorator lists `Idempotency` in `deps`. */
export const hasIdempotencyDep = (project: SourceProject, component: SourceComponent): boolean =>
  depsOf(project, component).some((dep) => dep.kind === "framework" && dep.name === "Idempotency");

/** Whether `declaration` is a self-fenced `writes-idempotent` `@Port` (`fenced: true`) or `@Injectable` (`Idempotency` in `deps`). */
export function isSelfFencedDeclaration(
  project: SourceProject,
  declaration: ts.Declaration,
): boolean {
  if (!ts.isClassDeclaration(declaration)) return false;
  const portOpts = optionsOf(decoratorNamed(declaration, "Port"));
  if (portOpts !== undefined) {
    return (
      literalOf(portOpts, "effect") === "writes-idempotent" &&
      propertyOf(portOpts, "fenced")?.initializer.kind === ts.SyntaxKind.TrueKeyword
    );
  }
  const injectable = decoratorNamed(declaration, "Injectable");
  if (injectable === undefined) return false;
  if (literalOf(optionsOf(injectable), "effect") !== "writes-idempotent") return false;
  return hasIdempotencyDep(project, {
    file: "",
    className: declaration.name?.text ?? "default",
    decorator: "Injectable",
    declaration,
    decoratorNode: injectable,
  });
}
