import { byName } from "../../core/order.js";
import { ComponentKind } from "../runtime/records.js";
import { definedOf } from "../../infrastructure/clock.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { Class } from "../../components/injection.js";
import type { DtoClass } from "../../dto/types.js";
import { StepKind, type FlowPath, type Step } from "../ast.js";
import {
  declarationOf,
  isFieldMap,
  type WorkflowDeclaration,
  type WorkflowFinishDeclaration,
  type WorkflowStartDeclaration,
} from "../decorators/declaration.js";
import { oneOf, type ListWrapper, type OutputShape, type ValueShape } from "../dto-wrappers.js";
import type { ComponentName } from "../registry.js";
import { subPathsOf } from "./child-placements.js";
import { shapeLabel } from "./labels.js";
import { slotOfField, type SlotKey } from "./scope.js";

/**
 * A child workflow as its parent sees it (#263): a component "start input → one of its finishes'
 * outputs". Its starts with their input fields (one entry for a start taking one DTO or one list,
 * one per field of a map input), and its output — the output classes of its finishes, one value
 * when they share one class, a `oneOf(…)` of them otherwise (two finishes of one class are one
 * case). Read from the child's own declaration, never from the parent's graph.
 */

/** One field of a start's input: the whole input (`CompanyDto`, `listOf(…)`) or a map's field. */
export interface ChildStartField {
  /** The map's field name; the start's name for a whole input. */
  readonly name: string;
  readonly shape: ValueShape;
  readonly slot: SlotKey;
  readonly isRequired: boolean;
  readonly isList: boolean;
}

/** One start of the child: where its execution may enter. */
export interface ChildStart {
  readonly name: ComponentName;
  readonly component: Class;
  readonly fields: readonly ChildStartField[];
}

export interface ChildWorkflow {
  readonly name: ComponentName;
  readonly starts: readonly ChildStart[];
  /** The finishes its flow reaches, sorted by name (`.onFinish(F, …)` names one of them, #1275). */
  readonly finishes: readonly Class[];
  /** The distinct output classes of its finishes, sorted by name. */
  readonly outputs: readonly (DtoClass | ListWrapper)[];
  /** What it gives its parent: one class, a `oneOf(…)` of several, nothing without a finish. */
  readonly output?: OutputShape;
}

const fieldOf = (name: string, shape: ValueShape): ChildStartField => {
  const { slot, isRequired, isList } = slotOfField(shape);
  return { name, shape, slot, isRequired, isList };
};

function startOf(component: Class, declaration: WorkflowStartDeclaration): ChildStart {
  const name = declaration.options.name as ComponentName;
  const { input } = declaration.options;
  const fields = isFieldMap(input)
    ? Object.entries(input).map(([field, shape]) => fieldOf(field, shape))
    : [fieldOf(name, input)];
  return { name, component, fields };
}

/** Every step of a path and of its sub-paths (routes, branches, side paths, quorum groups). */
function allSteps(steps: readonly Step[]): readonly Step[] {
  return steps.flatMap((step): readonly Step[] =>
    step.kind === StepKind.To ||
    step.kind === StepKind.InParallel ||
    step.kind === StepKind.ForEachItem
      ? [step]
      : [step, ...subPathsOf(step).flatMap((path) => allSteps(path.steps))],
  );
}

/** The finishes a flow names — `.toFinish(F)` and `route(F)` — with what each declared, each once. */
function finishDeclarationsOf(
  flow: readonly FlowPath[],
): readonly { readonly finish: Class; readonly declaration: WorkflowFinishDeclaration }[] {
  const targets = new Set<Class>();
  for (const step of flow.flatMap((path) => allSteps(path.steps))) {
    if (step.kind === StepKind.To) targets.add(step.target);
    else if (step.kind === StepKind.ChooseOne)
      for (const route of step.routes) targets.add(route.target);
  }
  return [...targets].flatMap((finish) => {
    const declaration = declarationOf(finish);
    return declaration?.kind === ComponentKind.WorkflowFinish ? [{ finish, declaration }] : [];
  });
}

/** The finish classes a flow names: `.toFinish(F)` and `route(F)`. */
export const finishesOf = (flow: readonly FlowPath[]): readonly Class[] =>
  finishDeclarationsOf(flow).map(({ finish }) => finish);

function outputsOf(flow: readonly FlowPath[]): readonly (DtoClass | ListWrapper)[] {
  const outputs = finishDeclarationsOf(flow).map(({ declaration }) => declaration.options.output);
  const byLabel = new Map(outputs.map((output) => [shapeLabel(output), output]));
  return [...byLabel.values()].sort((first, second) =>
    byName(shapeLabel(first), shapeLabel(second)),
  );
}

const outputShapeOf = (
  outputs: readonly (DtoClass | ListWrapper)[],
  workflow: string,
): OutputShape | undefined => {
  const [first, second] = outputs;
  if (second === undefined) return first;
  const classes = outputs.filter((output): output is DtoClass => typeof output === "function");
  const [firstClass, secondClass, ...moreClasses] = classes;
  if (classes.length !== outputs.length) {
    throw new ConfigError.FlowSyntax({
      message: `${workflow}: its finishes give ${outputs
        .map(shapeLabel)
        .join(
          " and ",
        )} — a list output cannot be one of several; give every finish the same list, or end the lists in one finish`,
    });
  }
  return oneOf(
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    definedOf(firstClass, "two outputs, all classes: a first"),
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    definedOf(secondClass, "two outputs, all classes: a second"),
    ...moreClasses,
  );
};

function summarise(declaration: WorkflowDeclaration): ChildWorkflow {
  const { flow, name } = declaration.options;
  const starts = flow.flatMap((path): readonly ChildStart[] => {
    const start = declarationOf(path.source.node);
    return start?.kind === ComponentKind.WorkflowStart ? [startOf(path.source.node, start)] : [];
  });
  const unique = [...new Map(starts.map((start) => [start.name, start])).values()].sort(
    (first, second) => byName(first.name, second.name),
  );
  const outputs = outputsOf(flow);
  const output = outputShapeOf(outputs, name);
  return {
    name: name as ComponentName,
    starts: unique,
    finishes: [...finishesOf(flow)].sort((first, second) => byName(first.name, second.name)),
    outputs,
    ...(output === undefined ? {} : { output }),
  };
}

/** The node classes the steps name (a quorum group's own path included). */
function stepClassesOf(steps: readonly Step[]): readonly Class[] {
  return allSteps(steps).flatMap((step): readonly Class[] => {
    if (step.kind === StepKind.To) return [step.target];
    if (step.kind === StepKind.InParallel) return step.branches.map((branch) => branch.target);
    if (step.kind === StepKind.ForEachItem) return [step.branch.target];
    return step.kind === StepKind.ChooseOne ? step.routes.map((route) => route.target) : [];
  });
}

/** Every node class a flow names: its sources and the targets of every step, side paths included. */
export function flowClassesOf(flow: readonly FlowPath[]): readonly Class[] {
  return flow.flatMap((path) => [path.source.node, ...stepClassesOf(path.steps)]);
}

/**
 * The workflow classes a flow launches: `.toWorkflow(W)`, `.onRoute(toWorkflow(W))`, `.forEachItem(toWorkflow(W), …)` —
 * never `self`, the workflow the flow belongs to, when given (a recursion, #264, #1287).
 */
export const childClassesOf = (flow: readonly FlowPath[], self?: Class): readonly Class[] =>
  flowClassesOf(flow).filter(
    (target) => declarationOf(target)?.kind === ComponentKind.Workflow && target !== self,
  );

/** The workflows and, depth first, every child workflow they launch, each once. */
export function withChildWorkflows(workflows: readonly Class[]): readonly Class[] {
  const found = new Set<Class>();
  const visit = (workflow: Class): void => {
    if (found.has(workflow)) return;
    found.add(workflow);
    const declaration = declarationOf(workflow);
    if (declaration?.kind === ComponentKind.Workflow)
      childClassesOf(declaration.options.flow, workflow).forEach(visit);
  };
  workflows.forEach(visit);
  return [...found];
}

/**
 * The workflows and every child workflow they launch, each once, every child before the workflows
 * that launch it (#336: a parent's `configHash` covers its children's, so they are built first).
 */
export function childrenFirst(workflows: readonly Class[]): readonly Class[] {
  const entered = new Set<Class>();
  const ordered: Class[] = [];
  const visit = (workflow: Class): void => {
    if (entered.has(workflow)) return;
    entered.add(workflow);
    const declaration = declarationOf(workflow);
    if (declaration?.kind === ComponentKind.Workflow)
      childClassesOf(declaration.options.flow, workflow).forEach(visit);
    ordered.push(workflow);
  };
  workflows.forEach(visit);
  return ordered;
}

const summaries = new WeakMap<Class, ChildWorkflow>();

/** The child's starts and output; `undefined` for a class that is not a `@Workflow`. */
export function childWorkflowOf(workflow: Class): ChildWorkflow | undefined {
  const known = summaries.get(workflow);
  if (known !== undefined) return known;
  const declaration = declarationOf(workflow);
  if (declaration?.kind !== ComponentKind.Workflow) return undefined;
  const child = summarise(declaration);
  summaries.set(workflow, child);
  return child;
}
