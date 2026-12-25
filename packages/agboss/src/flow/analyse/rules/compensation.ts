import type { Class } from "../../../components/injection.js";
import { violation, type RuleCode, type RuleViolation } from "../../../graph/rule-error.js";
import type { ActionDeclaration } from "../../decorators/declaration.js";
import {
  actionDeclarationOf,
  compensatingNodes,
  type CompensatingNode,
  componentLabel,
  undoableActionsOf,
} from "../compensation.js";
import type { Undoables } from "../compensation-state.js";
import { checkCompensations } from "../compensation-parts.js";
import { EdgeKind, reachableFrom, type FlowNode } from "../flow-graph.js";
import type { AnalysisContext } from "./context.js";
import { findingViolations, tooLargeViolation } from "./compensation-findings.js";
import { inputRules } from "./compensation-inputs.js";

/**
 * Declared action compensation (#339): `@Action({ compensateWith, committedBy })` name `@Action`
 * classes (`[action.compensator-not-an-action]`, `[action.committer-not-an-action]` — an undo is
 * code, never a model call), an action neither undoes nor commits itself, nor does its undo action commit it (`[action.self-compensation]`), an undo
 * action is not undone (`[action.compensator-compensates]`, no chains), and the undo reads only what
 * the path holds right after the action (`[action.invalid-compensator-input]`) — what reached the
 * action and what it returned, on every path; `committedBy` without `compensateWith` has no effect
 * (`[action.committer-without-compensator]`, #339 S3). The path rules, from the walk of
 * `compensation-walk.ts`: a side path entered after an undoable action reaches a finish without its
 * undo action (`[flow.uncompensated-action]`); with `committedBy`, a path from the action reaches a
 * finish with neither the committer nor the undo (`[flow.uncommitted-action]`, an error: leaving
 * `committedBy` out says "the finish commits"); undo actions on one path not newest first
 * (`[flow.compensation-out-of-order]`); a committer no path from the action reaches
 * (`[flow.committer-unreachable]`, an error since #1455: S6 rests on it). A flow whose walk does not end within
 * `MAX_STATES`, nor those of its parts (`compensation-parts.ts`), is refused (`[flow.analysis-too-large]`, #1756): what was not walked is not proven.
 */

/** `[action.compensator-not-an-action]` / `[action.committer-not-an-action]`. */
function notAnAction(
  node: FlowNode,
  option: "compensateWith" | "committedBy",
  value: Class | undefined,
): readonly RuleViolation[] {
  if (actionDeclarationOf(value) !== undefined) return [];
  const isUndo = option === "compensateWith";
  const code: RuleCode = isUndo
    ? "action.compensator-not-an-action"
    : "action.committer-not-an-action";
  const message =
    `${node.name}: ${option} ${componentLabel(value)} is not an @Action — ` +
    (isUndo
      ? "an undo is code, never a model call: name an @Action class that undoes it"
      : "name the @Action after which nothing undoes it, or leave committedBy out (a finish commits it)");
  return [violation(code, message, [node.name])];
}

/** `[action.self-compensation]` / `[action.compensator-compensates]` of a valid undo action. */
function undoShape(
  node: FlowNode,
  compensator: Class | undefined,
  undo: ActionDeclaration,
): RuleViolation[] {
  if (compensator === node.component) {
    const message = `${node.name}: compensateWith names the action itself — name the @Action that undoes it`;
    return [violation("action.self-compensation", message, [node.name])];
  }
  if (undo.options.compensateWith === undefined) return [];
  const message =
    `${undo.options.name} undoes ${node.name} and declares compensateWith ` +
    `${componentLabel(undo.options.compensateWith)} itself — an undo action is not undone (no ` +
    `chains); remove compensateWith from ${undo.options.name}`;
  return [violation("action.compensator-compensates", message, [node.name, undo.options.name])];
}

/** `[action.committer-without-compensator]`: nothing undoes the action, so nothing commits it. */
function committerWithoutCompensator(node: FlowNode, committer: Class | undefined): RuleViolation {
  const message =
    `${node.name}: committedBy ${componentLabel(committer)} has no effect without compensateWith ` +
    `— nothing undoes ${node.name}, so nothing commits it; add compensateWith (the @Action that ` +
    "undoes it), or remove committedBy";
  return violation("action.committer-without-compensator", message, [node.name]);
}

/**
 * `[action.self-compensation]` of `committedBy`: by itself the action would be committed as it succeeds, and never undone; by
 * its undo action, every run but the newest would stay without a word.
 */
function selfCommitted(
  node: FlowNode,
  { compensateWith, committedBy }: ActionDeclaration["options"],
): readonly RuleViolation[] {
  // both options are undefined when a circular import hides the undo action and no committer is named
  if (committedBy === undefined) return [];
  if (committedBy !== node.component && committedBy !== compensateWith) return [];
  const named =
    committedBy === node.component
      ? "the action itself"
      : `${componentLabel(committedBy)}, its undo action: a visit of it undoes the newest run and commits every other`;
  const message =
    `${node.name}: committedBy names ${named} — name a later @Action that commits it, or ` +
    "leave committedBy out (a finish then commits it)";
  return [violation("action.self-compensation", message, [node.name])];
}

function declarationRules({ node, declaration }: CompensatingNode): readonly RuleViolation[] {
  const { options } = declaration;
  const found: RuleViolation[] = [];
  if ("committedBy" in options)
    found.push(...notAnAction(node, "committedBy", options.committedBy));
  // a compensating node has one of the two options: without `compensateWith` it has `committedBy`
  if (!("compensateWith" in options))
    return [...found, committerWithoutCompensator(node, options.committedBy)];
  found.push(...selfCommitted(node, options));
  const undo = actionDeclarationOf(options.compensateWith);
  if (undo === undefined)
    return [...found, ...notAnAction(node, "compensateWith", options.compensateWith)];
  return [...found, ...undoShape(node, options.compensateWith, undo)];
}

/** Whether a path can break a path rule: it enters a side path, owes a committer, or runs an undo action itself. */
const canBreakPathRules = ({ graph }: AnalysisContext, undoables: Undoables): boolean =>
  graph.edges.some(({ kind }) => kind === EdgeKind.Error || kind === EdgeKind.JoinError) ||
  [...undoables.values()].some(
    ({ committer, compensator }) => committer !== undefined || graph.nodes.has(compensator),
  );

function compensationPathRules(
  context: AnalysisContext,
  undoables: Undoables,
): readonly RuleViolation[] {
  if (!canBreakPathRules(context, undoables)) return [];
  const { findings, isTooLarge, sharing } = checkCompensations(context.graph, undoables);
  const found = new Map<string, RuleViolation>();
  for (const problem of findings.flatMap((finding) => findingViolations(finding, undoables)))
    found.set(`${problem.code}\u0000${problem.message}`, problem);
  return isTooLarge
    ? [...found.values(), tooLargeViolation(undoables, sharing)]
    : [...found.values()];
}

/** `[flow.committer-unreachable]` (S6, an error since #1455): no path from the action reaches its committing action. */
function committerReachableRules(
  context: AnalysisContext,
  undoables: Undoables,
): readonly RuleViolation[] {
  return [...undoables.values()].flatMap(({ action, committer, compensator }) => {
    if (committer === undefined) return [];
    if (reachableFrom([action], context.graph.edges).has(committer)) return [];
    const message =
      `${action} is committed by ${committer}, which no path from ${action} reaches — every ` +
      `path after it must run ${compensator}; add ${committer} after it, or leave committedBy out`;
    return [violation("flow.committer-unreachable", message, [action, committer])];
  });
}

export function compensationRules(context: AnalysisContext): readonly RuleViolation[] {
  const nodes = compensatingNodes(context.graph);
  const undoables = undoableActionsOf(context.graph);
  return [
    ...nodes.flatMap((compensating) => [
      ...declarationRules(compensating),
      ...(undoables.has(compensating.node.name) ? inputRules(context, compensating.node) : []),
    ]),
    ...compensationPathRules(context, undoables),
    ...committerReachableRules(context, undoables),
  ];
}
