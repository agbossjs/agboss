import ts from "typescript";
import { frameworkImportOf, type SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { depOf, literalOf, optionsOf, statedEffect } from "./declared.js";
import { at, isStep, WRITING, type Effect, type EffectFinding } from "./model.js";

/**
 * `[effect.unprotected-write]` (decisions 48 & 57): in a tool or an action that says `idempotent`, a
 * call on an injected service that writes must sit inside the `Idempotency` callback of its kind —
 * found by walking the class's own methods and its local arrow helpers from `execute`, each at the
 * scope its caller is in, so a clean refactor into a private method is no false positive.
 */

/** The `Idempotency` method a callback is handed to. */
type Scope = "runOnce" | "sendOnce" | "fenced";

const GUARDS: Readonly<Record<string, Scope>> = {
  runOnce: "runOnce",
  sendOnce: "sendOnce",
  fenced: "fenced",
};

/** Whether a write of `effect` is allowed in `scope` (the matrix of #1459, as far as source shows it). */
function permits(scope: Scope | undefined, effect: Effect): boolean {
  if (!WRITING.has(effect)) return true;
  if (scope === "runOnce") return effect === "writes-db" || effect === "writes-idempotent";
  if (scope === "sendOnce") return effect === "writes-external";
  return scope === "fenced" && effect === "writes-idempotent";
}

const guardFor = (effect: Effect): string => {
  if (effect === "writes-db") return "Idempotency.runOnce";
  if (effect === "writes-external") return "Idempotency.sendOnce's send";
  return "Idempotency.fenced or runOnce";
};

/** What a walk knows of the class. */
interface Walk {
  readonly project: SourceProject;
  readonly component: SourceComponent;
  /** Field → what the injected service says (writing or reading). */
  readonly services: ReadonlyMap<string, Effect>;
  /** The fields that hold `Idempotency`. */
  readonly guards: ReadonlySet<string>;
  readonly methods: ReadonlyMap<string, ts.MethodDeclaration>;
  readonly found: EffectFinding[];
  readonly walked: Set<string>;
}

type Locals = ReadonlyMap<string, ts.Node>;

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
function fieldsOf(project: SourceProject, declaration: ts.ClassDeclaration) {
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
function thisMember(expression: ts.Expression): string | undefined {
  const isThis =
    ts.isPropertyAccessExpression(expression) &&
    expression.expression.kind === ts.SyntaxKind.ThisKeyword;
  return isThis ? expression.name.text : undefined;
}

/** The arrow helpers a block declares by name (`const f = () => …`): what a direct call `f()` runs. */
function localsOf(node: ts.Node, outer: Locals): Locals {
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

/** The body a guard callback property or method has, and whether it runs in the guard's scope. */
function calledBack(
  property: ts.ObjectLiteralElementLike,
): { body: ts.Node; inScope: boolean } | undefined {
  if (!ts.isPropertyAssignment(property) && !ts.isMethodDeclaration(property)) return undefined;
  const name = property.name.getText();
  const body = ts.isPropertyAssignment(property) ? property.initializer : property;
  // a lookup runs outside any write scope: it reads only
  return { body, inScope: name !== "reconcile" && name !== "isDefiniteFailure" && name !== "poll" };
}

function report(walk: Walk, node: ts.Node, what: string, effect: Effect): void {
  walk.found.push({
    code: "effect.unprotected-write",
    component: walk.component,
    ...at(walk.project, node),
    message: `${walk.component.className} is idempotent, but calls ${what} (${effect}) outside ${guardFor(effect)} — a repeat after a takeover would repeat the write`,
  });
}

function followMethod(walk: Walk, name: string, scope: Scope | undefined): void {
  const key = `${name}:${scope ?? "none"}`;
  const method = walk.methods.get(name);
  if (method?.body === undefined || walk.walked.has(key)) return;
  walk.walked.add(key);
  visit(walk, method.body, scope, localsOf(method.body, new Map()));
}

/** The callbacks handed to a guard run in its scope. */
function visitCallbacks(
  walk: Walk,
  args: ts.NodeArray<ts.Expression>,
  guard: Scope,
  locals: Locals,
): void {
  for (const argument of args) {
    if (!ts.isObjectLiteralExpression(argument)) {
      visit(walk, argument, guard, locals);
      continue;
    }
    for (const property of argument.properties) {
      const back = calledBack(property);
      if (back !== undefined) visit(walk, back.body, back.inScope ? guard : undefined, locals);
    }
  }
}

/** The guard a call is made on (`this.idempotency.runOnce(…)`); undefined for any other call. */
function guardOf(walk: Walk, callee: ts.PropertyAccessExpression): Scope | undefined {
  const holder = thisMember(callee.expression);
  return holder !== undefined && walk.guards.has(holder) ? GUARDS[callee.name.text] : undefined;
}

/** A call on an injected service that writes where its callback says it may not. */
function checkService(
  walk: Walk,
  call: ts.CallExpression,
  callee: ts.PropertyAccessExpression,
  scope: Scope | undefined,
): void {
  const holder = thisMember(callee.expression);
  const effect = holder === undefined ? undefined : walk.services.get(holder);
  if (holder !== undefined && effect !== undefined && !permits(scope, effect))
    report(walk, call, `this.${holder}.${callee.name.text}`, effect);
}

/** One call: a guard hands its callbacks a scope, a service is checked, an own method is followed. Whether it handled the arguments. */
function visitCall(
  walk: Walk,
  call: ts.CallExpression,
  scope: Scope | undefined,
  locals: Locals,
): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) {
    const helper = locals.get(callee.text);
    if (helper !== undefined) visit(walk, helper, scope, locals);
    return false;
  }
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const guard = guardOf(walk, callee);
  if (guard !== undefined) {
    visitCallbacks(walk, call.arguments, guard, locals);
    return true;
  }
  checkService(walk, call, callee, scope);
  if (callee.expression.kind === ts.SyntaxKind.ThisKeyword)
    followMethod(walk, callee.name.text, scope);
  return false;
}

function visit(walk: Walk, node: ts.Node, scope: Scope | undefined, locals: Locals): void {
  if (ts.isCallExpression(node) && visitCall(walk, node, scope, locals)) return;
  const inner = localsOf(node, locals);
  ts.forEachChild(node, (child) => {
    visit(walk, child, scope, inner);
  });
}

/** The unprotected writes of an `idempotent` tool or action: calls on a writing service outside its guard. */
export function writeFindings(project: SourceProject, component: SourceComponent): EffectFinding[] {
  const declared = literalOf(optionsOf(component.decoratorNode), "effect");
  if (!isStep(component) || declared !== "idempotent") return [];
  const { declaration } = component;
  const { services, guards } = fieldsOf(project, declaration);
  const methods = new Map<string, ts.MethodDeclaration>();
  for (const member of declaration.members)
    if (ts.isMethodDeclaration(member)) methods.set(member.name.getText(), member);
  const walk: Walk = {
    project,
    component,
    services,
    guards,
    methods,
    found: [],
    walked: new Set(),
  };
  followMethod(walk, "execute", undefined);
  return walk.found;
}
