import ts from "typescript";
import { frameworkImportOf } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { depOf, isSelfFencedDeclaration, statedEffect } from "./declared.js";
import { mcpServerOf, type McpServerInfo } from "./mcp.js";
import type { Effect } from "./model.js";

/** The parts of a class a walk of its methods starts from (#1459, #1492): the fields that hold an injected service, `@McpServer` or `Idempotency`, `this.<member>`, the arrow helpers a block declares. */

export type Locals = ReadonlyMap<string, ts.Node>;

export interface ServiceField {
  readonly effect: Effect;
  readonly selfFenced: boolean;
}

export interface ClassFields {
  readonly services: Map<string, ServiceField>;
  readonly mcpServers: Map<string, McpServerInfo>;
  readonly guards: Set<string>;
}

type FieldHeld =
  | { readonly kind: "guard" }
  | { readonly kind: "mcp"; readonly mcp: McpServerInfo }
  | { readonly kind: "service"; readonly field: ServiceField };

function heldOfDeclaration(
  project: SourceProject,
  declaration: ts.Declaration,
): FieldHeld | undefined {
  if (ts.isClassDeclaration(declaration)) {
    const mcp = mcpServerOf(project, declaration);
    if (mcp !== undefined) return { kind: "mcp", mcp };
  }
  const effect = statedEffect(declaration, project);
  if (effect === undefined) return undefined;
  return {
    kind: "service",
    field: { effect, selfFenced: isSelfFencedDeclaration(project, declaration) },
  };
}

/** What a constructor parameter holds: `Idempotency`, an `@McpServer`, a service/port/token that says something, or none. */
function fieldOf(
  project: SourceProject,
  parameter: ts.ParameterDeclaration,
): { readonly name: string; readonly held: FieldHeld } | undefined {
  const type = parameter.type;
  if (!ts.isIdentifier(parameter.name) || type === undefined) return undefined;
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
  if (frameworkImportOf(type.typeName.getSourceFile(), type.typeName.text) === "Idempotency")
    return { name: parameter.name.text, held: { kind: "guard" } };
  const dep = depOf(project, type.typeName);
  const held = dep?.kind === "project" ? heldOfDeclaration(project, dep.declaration) : undefined;
  return held === undefined ? undefined : { name: parameter.name.text, held };
}

/** The fields of the class that hold an injected service, `@McpServer`, or `Idempotency`. */
export function fieldsOf(project: SourceProject, declaration: ts.ClassDeclaration): ClassFields {
  const services = new Map<string, ServiceField>();
  const mcpServers = new Map<string, McpServerInfo>();
  const guards = new Set<string>();
  const constructor = declaration.members.find(ts.isConstructorDeclaration);
  for (const parameter of constructor?.parameters ?? []) {
    const found = fieldOf(project, parameter);
    if (found === undefined) continue;
    if (found.held.kind === "guard") guards.add(found.name);
    else if (found.held.kind === "mcp") mcpServers.set(found.name, found.held.mcp);
    else services.set(found.name, found.held.field);
  }
  return { services, mcpServers, guards };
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
