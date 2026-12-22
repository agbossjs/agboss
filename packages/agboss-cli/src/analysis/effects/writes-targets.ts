import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { hasIdempotencyDep, literalOf, optionsOf } from "./declared.js";
import { isReadOnlyKind, isStep, WRITING } from "./model.js";
import { fieldsOf, type ClassFields } from "./walk-parts.js";

/**
 * Which classes and root methods `writes.ts` walks (#1459, #1492, Decision 146):
 * - `idempotent` `@Tool`/`@Action` (`execute`),
 * - `Idempotency`-owning `@Injectable` services (every public business method and function property),
 * - `@Channel` (`poll`),
 * - `read-only` `@Tool`/`@Action` and `READ_ONLY_KINDS` holding a mixed/writing `@McpServer`,
 * - `simulate()` of a step and the `simulate` callbacks of its `Idempotency` calls (#1620): read-only.
 */

export type WalkMode = "idempotent" | "service" | "poll" | "read-only" | "simulate";

export interface WalkTarget {
  readonly mode: WalkMode;
  readonly fields: ClassFields;
  readonly methods: ReadonlyMap<string, ts.MethodDeclaration>;
  readonly rootMethods: readonly string[];
  readonly rootExpressions: readonly ts.Node[];
}

const LIFECYCLE_HOOKS: ReadonlySet<string> = new Set([
  "onInit",
  "onStart",
  "onReady",
  "onStop",
  "onBeforeDestroy",
  "onDestroy",
  "onAbandon",
]);

function hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
  return (ts.getModifiers(node) ?? []).some((mod) => mod.kind === kind);
}

function isPublicInstanceMember(member: ts.ClassElement & ts.HasModifiers, name: string): boolean {
  if (LIFECYCLE_HOOKS.has(name) || name.startsWith("#")) return false;
  return (
    !hasModifier(member, ts.SyntaxKind.StaticKeyword) &&
    !hasModifier(member, ts.SyntaxKind.PrivateKeyword) &&
    !hasModifier(member, ts.SyntaxKind.ProtectedKeyword)
  );
}

export function methodsOfClass(
  declaration: ts.ClassDeclaration,
): Map<string, ts.MethodDeclaration> {
  const methods = new Map<string, ts.MethodDeclaration>();
  for (const member of declaration.members)
    if (ts.isMethodDeclaration(member)) methods.set(member.name.getText(), member);
  return methods;
}

function functionPropertiesOf(
  declaration: ts.ClassDeclaration,
  publicOnly: boolean,
): readonly ts.Node[] {
  const bodies: ts.Node[] = [];
  for (const member of declaration.members) {
    if (!ts.isPropertyDeclaration(member) || member.initializer === undefined) continue;
    const name = member.name.getText();
    if (hasModifier(member, ts.SyntaxKind.StaticKeyword)) continue;
    if (publicOnly && !isPublicInstanceMember(member, name)) continue;
    const init = member.initializer;
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) bodies.push(init.body);
  }
  return bodies;
}

function hasCheckedMcp(fields: ClassFields): boolean {
  for (const mcp of fields.mcpServers.values())
    if (WRITING.has(mcp.effectiveOverall) || mcp.hasOpaqueOverride) return true;
  return false;
}

/** Target for an `idempotent` step or an `Idempotency`-owning `@Injectable` service. */
export function writeTargetOf(
  project: SourceProject,
  component: SourceComponent,
): WalkTarget | undefined {
  const { declaration } = component;
  const fields = fieldsOf(project, declaration);
  const methods = methodsOfClass(declaration);
  if (isStep(component) && literalOf(optionsOf(component.decoratorNode), "effect") === "idempotent")
    return { mode: "idempotent", fields, methods, rootMethods: ["execute"], rootExpressions: [] };
  const isFencingService =
    component.decorator === "Injectable" &&
    !isReadOnlyKind(component) &&
    (fields.guards.size > 0 || hasIdempotencyDep(project, component));
  if (!isFencingService) return undefined;
  const rootMethods = [...methods.entries()]
    .filter(([name, m]) => isPublicInstanceMember(m, name))
    .map(([name]) => name);
  return {
    mode: "service",
    fields,
    methods,
    rootMethods,
    rootExpressions: functionPropertiesOf(declaration, true),
  };
}

/** Target for a `@Channel`'s `poll()`. */
export function pollTargetOf(
  project: SourceProject,
  component: SourceComponent,
): WalkTarget | undefined {
  if (component.decorator !== "Channel") return undefined;
  const { declaration } = component;
  return {
    mode: "poll",
    fields: fieldsOf(project, declaration),
    methods: methodsOfClass(declaration),
    rootMethods: ["poll"],
    rootExpressions: [],
  };
}

/** Target for a `read-only` step or `READ_ONLY_KINDS` component holding a mixed/writing `@McpServer`. */
export function readOnlyTargetOf(
  project: SourceProject,
  component: SourceComponent,
): WalkTarget | undefined {
  const isReadOnlyStep =
    isStep(component) && literalOf(optionsOf(component.decoratorNode), "effect") === "read-only";
  const byKind = isReadOnlyKind(component);
  if (!isReadOnlyStep && !byKind) return undefined;
  const { declaration } = component;
  const fields = fieldsOf(project, declaration);
  if (!hasCheckedMcp(fields)) return undefined;
  const methods = methodsOfClass(declaration);
  if (isReadOnlyStep)
    return { mode: "read-only", fields, methods, rootMethods: ["execute"], rootExpressions: [] };
  const rootMethods = [...methods.entries()]
    .filter(
      ([name, m]) => !LIFECYCLE_HOOKS.has(name) && !hasModifier(m, ts.SyntaxKind.StaticKeyword),
    )
    .map(([name]) => name);
  return {
    mode: "read-only",
    fields,
    methods,
    rootMethods,
    rootExpressions: functionPropertiesOf(declaration, false),
  };
}
