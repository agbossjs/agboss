import type { ChildExecutionRecord } from "../flow/runtime/child-records.js";
import { ChildExecutionStatus } from "../flow/runtime/child-records.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { GraphDeps } from "../graph/deps.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { placesBefore, type Visit } from "./fork-places.js";
import { targetText } from "./fork-visits.js";

/**
 * What a live fork would leave behind it unasked (#1621), besides approvals: checks that are not made again, work the source has
 * undone since or can yet undo. Each as the main-path visit to fork from, or before, instead.
 */

type Deps = Pick<GraphDeps<string>, "graph" | "childDepsOf" | "guardrails">;
/** Whether a step of the workflow `deps` run is one of the sought. */
type IsOne = (step: ExecutionStepRecord, deps: Deps) => boolean;

/** `node#2`, a copy in a parallel launch, is a visit of `node`. */
const nodeOf = ({ graph }: Deps, { nodeId }: Visit) =>
  graph.nodes.get(nodeId) ?? graph.nodes.get(nodeId.split("#")[0] ?? nodeId);

/** What the child execution ran on; `undefined` for a workflow this application no longer has there. */
function depsOfChild(deps: Deps, { launchedBy }: ChildExecutionRecord): Deps | undefined {
  const node = nodeOf(deps, launchedBy);
  if (node?.kind !== ComponentKind.Workflow) return undefined;
  return node.component === deps.graph.type ? deps : deps.childDepsOf?.(node.component);
}

/** Whether a child, or one below it, is one of the sought; one nobody can read is. */
function isWithinChild(
  parent: Deps,
  child: ChildExecutionRecord,
  isOne: (child: ChildExecutionRecord, deps: Deps) => boolean,
): boolean {
  const deps = depsOfChild(parent, child);
  if (deps === undefined || isOne(child, deps)) return true;
  return child.children.some((one) => isWithinChild(deps, one, isOne));
}

const launchesOf = (
  record: ExecutionHistoryRecord,
  deps: Deps,
  isOne: (child: ChildExecutionRecord, deps: Deps) => boolean,
): readonly Visit[] =>
  record.children
    .filter((child) => isWithinChild(deps, child, isOne))
    .map(({ launchedBy }) => launchedBy);

/** The visits before `index` at which a step is one of the sought: the record's own, or one in a child. */
const stepsBefore = (
  record: ExecutionHistoryRecord,
  deps: Deps,
  index: number,
  isOne: IsOne,
): readonly string[] =>
  placesBefore(record, deps.graph, index, {
    visits: launchesOf(record, deps, (child, own) => child.steps.some((step) => isOne(step, own))),
    isOne: (step) => isOne(step, deps),
  });

/** An action that only reads and gives nothing has one use: to stop the run. */
const isCheck: IsOne = ({ step }, deps) => {
  const declaration = nodeOf(deps, step)?.declaration;
  return (
    declaration?.kind === ComponentKind.Action &&
    declaration.options.effect === "read-only" &&
    declaration.options.output === undefined
  );
};

const isGuarded: IsOne = (one, deps) => {
  const nodeId = nodeOf(deps, one.step)?.id ?? one.step.nodeId;
  const { guardrails } = deps;
  const isDeclared =
    guardrails !== undefined &&
    [...guardrails.inputOf(nodeId), ...guardrails.outputOf(nodeId)].length > 0;
  return isDeclared || one.guardrailDecisions.length > 0 || isCheck(one, deps);
};

/** The steps before `index` with a guardrail, or that are a check themselves. */
export const guardsBefore = (
  record: ExecutionHistoryRecord,
  deps: Deps,
  index: number,
): readonly string[] => stepsBefore(record, deps, index, isGuarded);

const isUndoable: IsOne = ({ step }, deps) => {
  const declaration = nodeOf(deps, step)?.declaration;
  return (
    declaration?.kind === ComponentKind.Action && declaration.options.compensateWith !== undefined
  );
};

/**
 * The steps before `index` that did something an undo is declared for: their own, or a child's. A child the record does not have
 * may have done such a thing.
 */
export function undoableBefore(
  record: ExecutionHistoryRecord,
  deps: Deps,
  index: number,
): readonly string[] {
  const launched = new Set(record.children.map(({ launchedBy }) => targetText(launchedBy)));
  return stepsBefore(
    record,
    deps,
    index,
    (one, own) =>
      isUndoable(one, own) ||
      (own === deps &&
        nodeOf(own, one.step)?.kind === ComponentKind.Workflow &&
        !launched.has(targetText(one.step))),
  );
}

/** Whether a child may have undone work itself: its record does not list what its own undo did. */
const mayHaveUndone = (child: ChildExecutionRecord, deps: Deps): boolean =>
  child.steps.some((one) => isUndoable(one, deps)) &&
  (child.status !== ChildExecutionStatus.Finished ||
    child.steps.some((one) => one.error !== undefined));

/**
 * The steps before `index` whose work was undone, whatever became of the undo. A child's undo that its parent ran names a step of
 * the child, which may have the name of one of the parent's: both count.
 */
export function undoneBefore(
  record: ExecutionHistoryRecord,
  deps: Deps,
  index: number,
): readonly string[] {
  const undone = new Set(record.compensations.map((one) => targetText(one.compensated)));
  const children = launchesOf(
    record,
    deps,
    (child, own) =>
      mayHaveUndone(child, own) || child.steps.some(({ step }) => undone.has(targetText(step))),
  );
  return placesBefore(record, deps.graph, index, {
    visits: [...record.compensations.map((one) => one.compensated), ...children],
  });
}
