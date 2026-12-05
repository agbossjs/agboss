import ts from "typescript";
import { frameworkImportOf } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { depOf, statedEffect } from "./declared.js";
import type { Effect } from "./model.js";

/** The parts of a class a walk of its methods starts from (#1459, #1492): the fields that hold an injected service or `Idempotency`, `this.<member>`, the arrow helpers a block declares. */

export type Locals = ReadonlyMap<string, ts.Node>;

/** What a constructor parameter holds: `Idempotency`, a service that says something, or neither. */
function fieldOf(
  project: SourceProject,
  parameter: ts.ParameterDeclaration,
): { readonly name: string; readonly held: "guard" | Effect } | undefined {
  const type = parameter.type;
  if (!ts.isIdentifier(parameter.name) || type === undefined) return undefined;
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
  if (frameworkImportOf(type.typeName.getSourceFile(), type.typeName.text) === "Idempotency")
    return { name: parameter.name.text, held: "guard" };
  const dep = depOf(project, type.typeName);
  const effect = dep?.kind === "project" ? statedEffect(dep.declaration) : undefined;
  return effect === undefined ? undefined : { name: parameter.name.text, held: effect };
}

/** The fields of the class that hold an injected service or `Idempotency`. */
export function fieldsOf(
  project: SourceProject,
  declaration: ts.ClassDeclaration,
): { readonly services: Map<string, Effect>; readonly guards: Set<string> } {
  const services = new Map<string, Effect>();
  const guards = new Set<string>();
  const constructor = declaration.members.find(ts.isConstructorDeclaration);
  for (const parameter of constructor?.parameters ?? []) {
    const field = fieldOf(project, parameter);
    if (field === undefined) continue;
    if (field.held === "guard") guards.add(field.name);
    else services.set(field.name, field.held);
  }
  return { services, guards };
}

/** The member name a `this.<member>` access names; undefined for any other expression. */
export function thisMember(expression: ts.Expression): string | undefined {
  const isThis =
    ts.isPropertyAccessExpression(expression) &&
    expression.expression.kind === ts.SyntaxKind.ThisKeyword;
  return isThis ? expression.name.text : undefined;
}

/** The arrow helpers a block declares by name (`const f = () => …`): what a direct call `f()` runs. */
export function localsOf(node: ts.Node, outer: Locals): Locals {
  if (!ts.isBlock(node)) return outer;
  const next = new Map(outer);
  for (const statement of node.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const one of statement.declarationList.declarations) {
      const body = one.initializer;
      const isHelper =
        body !== undefined && (ts.isArrowFunction(body) || ts.isFunctionExpression(body));
      if (ts.isIdentifier(one.name) && isHelper) next.set(one.name.text, body.body);
    }
  }
  return next;
}
