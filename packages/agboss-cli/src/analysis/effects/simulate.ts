import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import type { EffectFinding } from "./model.js";
import { isStep } from "./model.js";
import { fieldsOf } from "./walk-parts.js";
import { runWalk } from "./writes.js";
import { methodsOfClass, type WalkTarget } from "./writes-targets.js";

/**
 * `[effect.simulate-writes]` (#1620, ADR-0046): the `simulate()` of a step and the `simulate` callbacks of its
 * `Idempotency` calls answer a dry run, so they read and write nothing — the walk is a read-only one.
 */

/** The `simulate` option of an `Idempotency` call's object literal: its callback's body or the method. */
function simulateOf(argument: ts.Expression): ts.Node | undefined {
  if (!ts.isObjectLiteralExpression(argument)) return undefined;
  for (const prop of argument.properties) {
    if (prop.name?.getText() !== "simulate") continue;
    if (ts.isPropertyAssignment(prop)) return prop.initializer;
    if (ts.isMethodDeclaration(prop)) return prop;
  }
  return undefined;
}

/** The `simulate` callbacks of the `this.<idempotency>.runOnce | sendOnce | fenced` calls inside `declaration`. */
function simulateCallbacksOf(
  declaration: ts.ClassDeclaration,
  guards: ReadonlySet<string>,
): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: callee } = node;
      const holder = ts.isPropertyAccessExpression(callee.expression)
        ? callee.expression
        : undefined;
      const isGuard =
        holder?.expression.kind === ts.SyntaxKind.ThisKeyword &&
        guards.has(holder.name.text) &&
        ["runOnce", "sendOnce", "fenced"].includes(callee.name.text);
      if (isGuard)
        for (const argument of node.arguments) {
          const simulate = simulateOf(argument);
          if (simulate !== undefined) found.push(simulate);
        }
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration);
  return found;
}

/** Target for the `simulate()` of a step and the `simulate` callbacks of its `Idempotency` calls (#1620). */
export function simulateTargetOf(
  project: SourceProject,
  component: SourceComponent,
): WalkTarget | undefined {
  const { declaration } = component;
  const fields = fieldsOf(project, declaration);
  const methods = methodsOfClass(declaration);
  const own = isStep(component) && methods.has("simulate") ? ["simulate"] : [];
  const callbacks =
    isStep(component) || component.decorator === "Injectable"
      ? simulateCallbacksOf(declaration, fields.guards)
      : [];
  if (own.length === 0 && callbacks.length === 0) return undefined;
  return { mode: "simulate", fields, methods, rootMethods: own, rootExpressions: callbacks };
}

/** `simulate()` and `simulate` callbacks that write (#1620): they are read-only, like a lookup. */
export function simulateFindings(
  project: SourceProject,
  component: SourceComponent,
): EffectFinding[] {
  return runWalk(project, component, simulateTargetOf(project, component), undefined);
}
