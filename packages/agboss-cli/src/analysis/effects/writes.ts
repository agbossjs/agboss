import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { literalOf, optionsOf } from "./declared.js";
import { at, isStep, WRITING, type Effect, type EffectFinding } from "./model.js";
import { fieldsOf, localsOf, thisMember, type Locals } from "./walk-parts.js";

/**
 * `[effect.unprotected-write]` (decisions 48 & 57): in a tool or an action that says `idempotent`, a
 * call on an injected service that writes must sit inside the `Idempotency` callback of its kind —
 * found by walking the class's own methods and its local arrow helpers from `execute`, each at the
 * scope its caller is in, so a clean refactor into a private method is no false positive.
 */

/** The `Idempotency` method a callback is handed to; `poll` is a channel's `poll()`, where nothing writes (#1492). */
type Scope = "runOnce" | "sendOnce" | "fenced" | "poll";

const GUARDS: Readonly<Record<string, Scope>> = {
  runOnce: "runOnce",
  sendOnce: "sendOnce",
  fenced: "fenced",
};

/** Whether a write of `effect` is allowed in `scope` (the matrix of #1459, as far as source shows it). */
function permits(scope: Scope | undefined, effect: Effect): boolean {
  if (!WRITING.has(effect)) return true;
  if (scope === "poll") return false;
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
  /** A channel's `poll()` is walked: it reads, every write — and `Idempotency` — is reported. */
  readonly isPoll?: boolean;
  readonly found: EffectFinding[];
  readonly walked: Set<string>;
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
  if (walk.isPoll === true) {
    walk.found.push({
      code: "effect.unprotected-write",
      component: walk.component,
      ...at(walk.project, node),
      message: `${walk.component.className}.poll calls ${what} (${effect}) — a channel's poll reads only: a call that writes is refused at run time; do it in send, or move it to the workflow`,
    });
    return;
  }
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
    // a poll reads: `Idempotency` has no place in it (its callbacks are not walked: the call itself is the finding)
    if (walk.isPoll === true)
      report(
        walk,
        call,
        `this.${thisMember(callee.expression) ?? "idempotency"}.${callee.name.text}`,
        "writes-idempotent",
      );
    else visitCallbacks(walk, call.arguments, guard, locals);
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

/** The writes a channel's `poll()` reaches in its own class (#1492): any call on an injected service that writes, and any use of `Idempotency`. */
export function pollFindings(project: SourceProject, component: SourceComponent): EffectFinding[] {
  if (component.decorator !== "Channel") return [];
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
    isPoll: true,
    found: [],
    walked: new Set(),
  };
  followMethod(walk, "poll", "poll");
  return walk.found;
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
