import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { mcpCallEffect, type McpServerInfo } from "./mcp.js";
import { at, WRITING, type Effect, type EffectFinding } from "./model.js";
import type { Locals } from "./walk-parts.js";
import type { WalkMode } from "./writes-targets.js";

/**
 * Diagnostic formatting and `Idempotency` callback scope dispatch for `writes.ts` (#1459, #1492, Decision 146).
 */

export type GuardScope =
  "runOnce" | "sendOnce" | "fenced" | "reconcile" | "isDefiniteFailure" | "poll";

export interface ReportSite {
  readonly project: SourceProject;
  readonly component: SourceComponent;
  readonly mode: WalkMode;
  readonly found: EffectFinding[];
}

const guardFor = (effect: Effect): string => {
  if (effect === "writes-db") return "Idempotency.runOnce";
  if (effect === "writes-external") return "Idempotency.sendOnce's send";
  return "Idempotency.fenced or runOnce";
};

export function reportWriteViolation(
  site: ReportSite,
  node: ts.Node,
  what: string,
  effect: Effect,
  selfFenced = false,
): void {
  if (site.mode === "simulate") {
    site.found.push({
      code: "effect.simulate-writes",
      component: site.component,
      ...at(site.project, node),
      message: `${site.component.className}'s simulate reaches ${what} (${effect}) — a simulate reads only: it answers a dry run and must write nothing`,
    });
    return;
  }
  if (site.mode === "read-only") {
    site.found.push({
      code: "effect.read-only-reaches-write",
      component: site.component,
      ...at(site.project, node),
      message: `${site.component.className} is read-only, but uses ${what} — only literal calls to "reads" tools of @McpServer({ toolEffects }) are allowed`,
    });
    return;
  }
  if (site.mode === "poll") {
    site.found.push({
      code: "effect.unprotected-write",
      component: site.component,
      ...at(site.project, node),
      message: `${site.component.className}.poll calls ${what} (${effect}) — a channel's poll reads only: a call that writes is refused at run time; do it in send, or move it to the workflow`,
    });
    return;
  }
  const where = selfFenced
    ? "the step's own body (outside Idempotency callbacks)"
    : guardFor(effect);
  const who = site.mode === "service" ? "owns Idempotency" : "is idempotent";
  site.found.push({
    code: "effect.unprotected-write",
    component: site.component,
    ...at(site.project, node),
    message: `${site.component.className} ${who}, but calls ${what} (${effect}) outside ${where} — a repeat after a takeover would repeat the write`,
  });
}

function propertyScope(
  name: string,
  guard: GuardScope,
  outer: GuardScope | undefined,
): GuardScope | undefined {
  if (name === "execute" || name === "send") return guard;
  if (name === "reconcile" || name === "recovery") return "reconcile";
  if (name === "isDefiniteFailure") return "isDefiniteFailure";
  return name === "poll" ? "poll" : outer;
}

function visitOptionProp(
  prop: ts.ObjectLiteralElementLike,
  guard: GuardScope,
  outer: GuardScope | undefined,
  locals: Locals,
  step: (node: ts.Node, scope: GuardScope | undefined) => void,
): void {
  if (ts.isSpreadAssignment(prop)) {
    step(prop.expression, guard);
    return;
  }
  if (ts.isShorthandPropertyAssignment(prop)) {
    const target = locals.get(prop.name.text);
    if (target !== undefined) step(target, propertyScope(prop.name.text, guard, outer));
    return;
  }
  if (!ts.isPropertyAssignment(prop) && !ts.isMethodDeclaration(prop)) return;
  const chosen = propertyScope(prop.name.getText(), guard, outer);
  step(ts.isPropertyAssignment(prop) ? prop.initializer : prop, chosen);
}

export function checkMcpCallSite(
  site: ReportSite,
  call: ts.CallExpression,
  holder: string,
  method: string,
  mcp: McpServerInfo,
  isPermitted: (effect: Effect) => boolean,
): void {
  if (method !== "call") {
    if (WRITING.has(mcp.effectiveOverall) || mcp.hasOpaqueOverride)
      reportWriteViolation(site, call, `this.${holder}.${method}`, mcp.effectiveOverall);
    return;
  }
  const outcome = mcpCallEffect(mcp, call);
  if (outcome === "dynamic") {
    reportWriteViolation(site, call, `this.${holder}.call(<non-literal>)`, mcp.effectiveOverall);
    return;
  }
  if (site.mode === "read-only" || site.mode === "simulate") {
    if (WRITING.has(outcome)) reportWriteViolation(site, call, `this.${holder}.call`, outcome);
    return;
  }
  if (!isPermitted(outcome)) reportWriteViolation(site, call, `this.${holder}.call`, outcome);
}

export function visitGuardArguments(
  args: ts.NodeArray<ts.Expression>,
  guard: GuardScope,
  outer: GuardScope | undefined,
  locals: Locals,
  step: (node: ts.Node, scope: GuardScope | undefined) => void,
): void {
  if (guard === "fenced") {
    if (args[0] !== undefined) step(args[0], outer);
    for (const cb of args.slice(1)) step(cb, "fenced");
    return;
  }
  for (const argument of args) {
    if (!ts.isObjectLiteralExpression(argument)) step(argument, guard);
    else for (const prop of argument.properties) visitOptionProp(prop, guard, outer, locals, step);
  }
}
