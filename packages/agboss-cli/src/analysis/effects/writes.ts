import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { unwrapExpression, type McpServerInfo } from "./mcp.js";
import { WRITING, type Effect, type EffectFinding } from "./model.js";
import { localsOf, thisMember, type Locals, type ServiceField } from "./walk-parts.js";
import {
  checkMcpCallSite,
  reportWriteViolation,
  visitGuardArguments,
  type GuardScope,
} from "./writes-report.js";
import {
  pollTargetOf,
  readOnlyTargetOf,
  writeTargetOf,
  type WalkMode,
  type WalkTarget,
} from "./writes-targets.js";

/**
 * `[effect.unprotected-write]` and AST `[effect.read-only-reaches-write]` (#1459, #1492, Decision 146):
 * walks `execute()` of steps, public methods of `Idempotency`-owning `@Injectable` services,
 * `Channel.poll()`, and `read-only` / `READ_ONLY_KINDS` components holding a mixed `@McpServer`.
 */

type Scope = GuardScope;

const GUARDS: Readonly<Record<string, Scope>> = {
  runOnce: "runOnce",
  sendOnce: "sendOnce",
  fenced: "fenced",
};

/** Whether a call of `effect` (and `selfFenced`) is allowed in `scope`. */
function permits(scope: Scope | undefined, effect: Effect, selfFenced = false): boolean {
  if (!WRITING.has(effect)) return scope !== "isDefiniteFailure" || effect === "pure";
  if (selfFenced) return scope === undefined;
  if (scope === "runOnce") return effect === "writes-db" || effect === "writes-idempotent";
  if (scope === "sendOnce") return effect === "writes-external";
  return scope === "fenced" && effect === "writes-idempotent";
}

interface Walk {
  readonly project: SourceProject;
  readonly component: SourceComponent;
  readonly mode: WalkMode;
  readonly services: ReadonlyMap<string, ServiceField>;
  readonly mcpServers: ReadonlyMap<string, McpServerInfo>;
  readonly hasWritingMcp: boolean;
  readonly guards: ReadonlySet<string>;
  readonly methods: ReadonlyMap<string, ts.MethodDeclaration>;
  readonly found: EffectFinding[];
  readonly walked: Set<string>;
}

const report = reportWriteViolation;

function followMethod(walk: Walk, name: string, scope: Scope | undefined): void {
  const key = `${name}:${scope ?? "none"}`;
  const method = walk.methods.get(name);
  if (method?.body === undefined || walk.walked.has(key)) return;
  walk.walked.add(key);
  visit(walk, method.body, scope, localsOf(method.body, new Map()));
}

function guardOf(walk: Walk, callee: ts.PropertyAccessExpression): Scope | undefined {
  const holder = thisMember(callee.expression);
  return holder !== undefined && walk.guards.has(holder) ? GUARDS[callee.name.text] : undefined;
}

function handleGuardCall(
  walk: Walk,
  call: ts.CallExpression,
  callee: ts.PropertyAccessExpression,
  guard: Scope,
  scope: Scope | undefined,
  locals: Locals,
): void {
  if (walk.mode === "poll" || walk.mode === "read-only" || walk.mode === "simulate") {
    const holder = thisMember(callee.expression) ?? "idempotency";
    report(walk, call, `this.${holder}.${callee.name.text}`, "writes-idempotent");
    return;
  }
  visitGuardArguments(call.arguments, guard, scope, locals, (node, next) => {
    visit(walk, node, next, locals);
  });
}

function handleHolderCall(
  walk: Walk,
  call: ts.CallExpression,
  holder: string,
  method: string,
  scope: Scope | undefined,
  locals: Locals,
): boolean {
  const mcp = walk.mcpServers.get(holder);
  if (mcp !== undefined) {
    for (const arg of call.arguments) visit(walk, arg, scope, locals);
    checkMcpCallSite(walk, call, holder, method, mcp, (outcome) => permits(scope, outcome, false));
    return true;
  }
  const svc = walk.services.get(holder);
  if (svc === undefined) return false;
  for (const arg of call.arguments) visit(walk, arg, scope, locals);
  if (walk.mode !== "read-only" && !permits(scope, svc.effect, svc.selfFenced))
    report(walk, call, `this.${holder}.${method}`, svc.effect, svc.selfFenced);
  return true;
}

function handlePropertyCall(
  walk: Walk,
  call: ts.CallExpression,
  callee: ts.PropertyAccessExpression,
  scope: Scope | undefined,
  locals: Locals,
): boolean {
  const guard = guardOf(walk, callee);
  if (guard !== undefined) {
    handleGuardCall(walk, call, callee, guard, scope, locals);
    return true;
  }
  const holder = thisMember(callee.expression);
  if (holder !== undefined && handleHolderCall(walk, call, holder, callee.name.text, scope, locals))
    return true;
  if (callee.expression.kind !== ts.SyntaxKind.ThisKeyword) return false;
  for (const arg of call.arguments) visit(walk, arg, scope, locals);
  followMethod(walk, callee.name.text, scope);
  return true;
}

function visitCall(
  walk: Walk,
  call: ts.CallExpression,
  scope: Scope | undefined,
  locals: Locals,
): boolean {
  const callee = unwrapExpression(call.expression);
  if (ts.isIdentifier(callee)) {
    const helper = locals.get(callee.text);
    if (helper !== undefined) visit(walk, helper, scope, locals);
    return false;
  }
  return ts.isPropertyAccessExpression(callee)
    ? handlePropertyCall(walk, call, callee, scope, locals)
    : false;
}

function checkLeakedMember(
  walk: Walk,
  node: ts.PropertyAccessExpression,
  scope: Scope | undefined,
): boolean {
  const holder = thisMember(node);
  if (holder === undefined) return false;
  const mcp = walk.mcpServers.get(holder);
  if (mcp !== undefined && (WRITING.has(mcp.effectiveOverall) || mcp.hasOpaqueOverride))
    report(walk, node, `this.${holder}`, mcp.effectiveOverall);
  const svc = walk.services.get(holder);
  if (svc !== undefined && walk.mode !== "read-only" && !permits(scope, svc.effect, svc.selfFenced))
    report(walk, node, `this.${holder}`, svc.effect, svc.selfFenced);
  return true;
}

function visitLeakedThis(walk: Walk, node: ts.Node, scope: Scope | undefined): boolean {
  if (ts.isPropertyAccessExpression(node)) return checkLeakedMember(walk, node, scope);
  if (node.kind === ts.SyntaxKind.ThisKeyword && walk.hasWritingMcp) {
    report(walk, node, "this", "writes-external");
    return true;
  }
  return false;
}

function visit(walk: Walk, node: ts.Node, scope: Scope | undefined, locals: Locals): void {
  if (ts.isCallExpression(node) && visitCall(walk, node, scope, locals)) return;
  if (visitLeakedThis(walk, node, scope)) return;
  const inner = localsOf(node, locals);
  ts.forEachChild(node, (child) => {
    visit(walk, child, scope, inner);
  });
}

export function runWalk(
  project: SourceProject,
  component: SourceComponent,
  target: WalkTarget | undefined,
  initialScope: Scope | undefined,
): EffectFinding[] {
  if (target === undefined) return [];
  const hasWritingMcp = [...target.fields.mcpServers.values()].some(
    (mcp) => WRITING.has(mcp.effectiveOverall) || mcp.hasOpaqueOverride,
  );
  const walk: Walk = {
    project,
    component,
    mode: target.mode,
    services: target.fields.services,
    mcpServers: target.fields.mcpServers,
    hasWritingMcp,
    guards: target.fields.guards,
    methods: target.methods,
    found: [],
    walked: new Set(),
  };
  for (const method of target.rootMethods) followMethod(walk, method, initialScope);
  for (const expr of target.rootExpressions)
    visit(walk, expr, initialScope, localsOf(expr, new Map()));
  return walk.found;
}

/** The writes a channel's `poll()` reaches in its own class (#1492). */
export function pollFindings(project: SourceProject, component: SourceComponent): EffectFinding[] {
  return runWalk(project, component, pollTargetOf(project, component), "poll");
}

/** Unprotected writes of `idempotent` steps and `Idempotency`-owning `@Injectable` services. */
export function writeFindings(project: SourceProject, component: SourceComponent): EffectFinding[] {
  return runWalk(project, component, writeTargetOf(project, component), undefined);
}

/** Mixed `@McpServer` tool checks on `read-only` steps and `READ_ONLY_KINDS` (#1459, Decision 146). */
export function readOnlyMcpFindings(
  project: SourceProject,
  component: SourceComponent,
): EffectFinding[] {
  return runWalk(project, component, readOnlyTargetOf(project, component), undefined);
}
