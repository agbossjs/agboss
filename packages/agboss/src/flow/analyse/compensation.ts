import { ComponentKind } from "../runtime/records.js";
import type { Class } from "../../components/injection.js";
import { declarationOf, type ActionDeclaration } from "../decorators/declaration.js";
import type { ComponentName } from "../registry.js";
import type { FlowGraph, FlowNode } from "./flow-graph.js";
import { classLabel } from "./labels.js";

/**
 * Declared action compensation as the analyser sees it (#339): every action of the graph with
 * `compensateWith` — its undo action and the action that commits it, by name. Only declarations that
 * pass the `action.*` rules take part in the path rules.
 */

/** One undoable action: what undoes it and, with `committedBy`, what commits it. */
export interface UndoableAction {
  readonly action: ComponentName;
  readonly compensator: ComponentName;
  readonly committer?: ComponentName;
}

/**
 * Whether the committer is neither the action nor its undo action (#1756). The walk would commit the first as it opens, while
 * the runtime opens its entry after it looked for what the visit commits. A visit of the second undoes one run and commits the
 * others, so the walk would find nothing open.
 */
export const isCommittedApart = ({ action, compensator, committer }: UndoableAction): boolean =>
  committer !== action && committer !== compensator;

/** The action declaration of a class; undefined for anything else (or `undefined` itself). */
export function actionDeclarationOf(component: Class | undefined): ActionDeclaration | undefined {
  const declaration = declarationOf(component);
  return declaration?.kind === ComponentKind.Action ? declaration : undefined;
}

/** An undoable action: its own declaration, and its undo action's class and declaration. */
export interface UndoOf {
  readonly action: ActionDeclaration;
  readonly undo: Class;
  readonly compensator: ActionDeclaration;
}

/**
 * The undo of an undoable action's class (#340, #633: one place, so a caller has one case — an
 * action and its undo action, or not undoable); `undefined` for anything else.
 */
export function undoOf(component: Class | undefined): UndoOf | undefined {
  const action = actionDeclarationOf(component);
  if (action === undefined) return undefined;
  const undo = action.options.compensateWith;
  const compensator = actionDeclarationOf(undo);
  // an action declaration is found for a class only, so an undo action found means an undo class
  return compensator === undefined ? undefined : { action, undo: undo as Class, compensator };
}

/** A class as a message names it: its component name, else its class name. */
export const componentLabel = (component: Class | undefined): string =>
  component === undefined
    ? "undefined (a circular import?)"
    : (declarationOf(component)?.options.name ?? classLabel(component));

/** An action of the graph that declares `compensateWith` or `committedBy`, with its declaration. */
export interface CompensatingNode {
  readonly node: FlowNode;
  readonly declaration: ActionDeclaration;
}

/** The actions of the graph that declare `compensateWith` or `committedBy`. */
export function compensatingNodes(graph: FlowGraph): readonly CompensatingNode[] {
  return [...graph.nodes.values()].flatMap((node) => {
    const declaration = actionDeclarationOf(node.component);
    if (declaration === undefined) return [];
    const { options } = declaration;
    return "compensateWith" in options || "committedBy" in options ? [{ node, declaration }] : [];
  });
}

/**
 * A node's undo, when it is a well-formed one: an action that undoes nothing itself (an action that
 * names itself has its own undo, so it is never well formed).
 */
function validCompensator(declaration: ActionDeclaration): ActionDeclaration | undefined {
  const compensator = actionDeclarationOf(declaration.options.compensateWith);
  if (compensator === undefined) return undefined;
  return compensator.options.compensateWith === undefined ? compensator : undefined;
}

/** Every well-formed undoable action of the graph, by its name: `isCommittedApart` says why some are not. */
export function undoableActionsOf(graph: FlowGraph): ReadonlyMap<ComponentName, UndoableAction> {
  const found = new Map<ComponentName, UndoableAction>();
  for (const { node, declaration } of compensatingNodes(graph)) {
    const compensator = validCompensator(declaration);
    if (compensator === undefined) continue;
    const committer = actionDeclarationOf(declaration.options.committedBy)?.options.name;
    const undoable = {
      action: node.name,
      compensator: compensator.options.name as ComponentName,
      ...(committer === undefined ? {} : { committer: committer as ComponentName }),
    };
    if (isCommittedApart(undoable)) found.set(node.name, undoable);
  }
  return found;
}
