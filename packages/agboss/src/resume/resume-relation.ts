import { ResumeProblemCode, type RestingPoint, type ResumeProblem } from "./resume-problems.js";
import {
  agentLoop,
  contexts,
  fileProcessors,
  handedDown,
  launches,
  limits,
  piiPolicies,
  routing,
  workflowLimits,
} from "./resume-other-checks.js";
import { answers, compensations, reads, scopeValues } from "./resume-scope-checks.js";
import { problem, type Check, type Site } from "./resume-site.js";
import type { ResumeSnapshot } from "./resume-snapshot.js";

export { ResumeProblemCode, type RestingPoint, type ResumeProblem } from "./resume-problems.js";
export { dtosOfSlot } from "./resume-site.js";

/**
 * Whether an execution resting at a node of one build may continue under another (#1465, ADR-0043): a relation
 * between two resume snapshots, never the equality of a hash. At the resting node the new build must have the node;
 * then, for every channel the checkpoint holds, the new build must read what the old one wrote. It answers with the
 * problems, by names and field paths; none is compatible.
 */

const CHECKS: readonly Check[] = [
  scopeValues,
  reads,
  answers,
  compensations,
  agentLoop,
  contexts,
  launches,
  routing,
  piiPolicies,
  fileProcessors,
  handedDown,
  workflowLimits,
  limits,
];

/** What a workflow that an execution rests inside of — the tree's root — says whatever node of it holds a child: its contexts, what it hands down, its ceilings. */
const TREE_CHECKS: readonly Check[] = [contexts, handedDown, workflowLimits];

/** The site of a resting point, or the problems that say why the new build has none. */
type Resolved = { readonly site: Site } | { readonly problems: readonly ResumeProblem[] };

function siteOf(old: ResumeSnapshot, next: ResumeSnapshot, point: RestingPoint): Resolved {
  const oldFlow = old.workflows[point.workflow];
  const oldNode = oldFlow?.nodes[point.node];
  if (oldFlow === undefined || oldNode === undefined) return { problems: [] };
  const nextFlow = next.workflows[point.workflow];
  const fail = (code: ResumeProblemCode, message: string): Resolved => ({
    problems: [problem({ point }, code, message)],
  });
  if (nextFlow === undefined)
    return fail(
      ResumeProblemCode.WorkflowRemoved,
      `${point.workflow} is not a workflow of the new build`,
    );
  const newNode = nextFlow.nodes[point.node];
  if (newNode === undefined)
    return fail(
      ResumeProblemCode.NodeRemoved,
      `${point.node} is not a node of ${point.workflow} now (a renamed node is a removed one)`,
    );
  if (newNode.kind !== oldNode.kind)
    return fail(
      ResumeProblemCode.NodeChanged,
      `${point.node} was a ${oldNode.kind}, it is a ${newNode.kind} now`,
    );
  return { site: { point, old: oldFlow, next: nextFlow, oldNode, newNode } };
}

/** The workflow-wide problems of the tree's root: a pause inside a child rests inside its parent too. */
function rootProblems(
  old: ResumeSnapshot,
  next: ResumeSnapshot,
  point: RestingPoint,
  root: string,
): readonly ResumeProblem[] {
  const oldFlow = old.workflows[root];
  const nextFlow = next.workflows[root];
  if (oldFlow === undefined || nextFlow === undefined) return [];
  // the tree checks read the two workflows only: no node of either is the place
  const nodeOfRoot = { kind: "workflow", reads: [], scopes: [] };
  const site: Site = {
    point: { workflow: root, node: point.node },
    old: oldFlow,
    next: nextFlow,
    oldNode: nodeOfRoot,
    newNode: nodeOfRoot,
  };
  return TREE_CHECKS.flatMap((check) => check(site));
}

/**
 * The problems of an execution resting at `point` under `next`, when it was written under `old`. `root` is the workflow
 * of the tree's root when the execution rests inside a child: what the root hands down to it is part of the checkpoint.
 */
export function restingProblems(
  old: ResumeSnapshot,
  next: ResumeSnapshot,
  point: RestingPoint,
  root?: string,
): readonly ResumeProblem[] {
  const found = siteOf(old, next, point);
  if ("problems" in found) return found.problems;
  const above =
    root === undefined || root === point.workflow ? [] : rootProblems(old, next, point, root);
  return [...CHECKS.flatMap((check) => check(found.site)), ...above];
}

/** Every point where an execution of `old` can rest. */
export const restingPointsOf = (old: ResumeSnapshot): readonly RestingPoint[] =>
  Object.entries(old.workflows).flatMap(([workflow, contract]) =>
    Object.keys(contract.nodes).map((node) => ({ workflow, node })),
  );

/** The verdict at one resting point: none of problems is compatible. */
export interface RestingVerdict {
  readonly point: RestingPoint;
  readonly problems: readonly ResumeProblem[];
}

/** The verdict at every point where an execution of `old` can rest under `next`. */
export const restingVerdicts = (
  old: ResumeSnapshot,
  next: ResumeSnapshot,
): readonly RestingVerdict[] =>
  restingPointsOf(old).map((point) => ({ point, problems: restingProblems(old, next, point) }));
