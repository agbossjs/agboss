import type { ComponentName } from "../registry.js";
import type { UndoableAction } from "./compensation.js";
import type { Undoables } from "./compensation-state.js";
import {
  CompensationFindingKind,
  MAX_STATES,
  walkCompensations,
  type CompensationFinding,
  type CompensationWalk,
} from "./compensation-walk.js";
import type { FlowGraph } from "./flow-graph.js";

/**
 * A flow whose walk is too large is walked again in parts (#1749). A walk over all undoable actions doubles its states with each
 * one a router runs or skips. But whether an action is still open at a finish depends on it and on the actions with the same
 * undo action only (a visit of that undo closes the newest of them), and whether two undos ran in the wrong order on those two
 * groups. So a walk for each group and one for each two of them, blind to every other action, miss nothing.
 */

export interface WalkLimits {
  /** The states of one walk. */
  readonly each: number;
  /** The states of all the parts together: about 80 steps that a router runs or skips, a second or two. */
  readonly total: number;
}

export const LIMITS: WalkLimits = { each: MAX_STATES, total: 3_000_000 };

export interface CompensationCheck {
  readonly findings: readonly CompensationFinding[];
  /** The findings are not all there are: the flow is refused, `[flow.analysis-too-large]`. */
  readonly isTooLarge: boolean;
  /** The groups of several actions, by their one undo action, that a walk stopped for. */
  readonly sharing: ReadonlyMap<ComponentName, Undoables>;
}

const NOBODY: CompensationCheck["sharing"] = new Map();

/** The undoable actions by their undo action, in the order of the graph. */
function groupsByUndo(undoables: Undoables): ReadonlyMap<ComponentName, Undoables> {
  const groups = new Map<ComponentName, Map<ComponentName, UndoableAction>>();
  for (const [action, undoable] of undoables) {
    const group = groups.get(undoable.compensator) ?? new Map<ComponentName, UndoableAction>();
    groups.set(undoable.compensator, group.set(action, undoable));
  }
  return groups;
}

/** Every two of `groups`: an undo closes the newest of its own group, so within one the order is always right. */
const pairsOf = (groups: readonly Undoables[]): readonly Undoables[] =>
  groups.flatMap((first, index) =>
    groups.slice(index + 1).map((second) => new Map([...first, ...second])),
  );

interface Part extends CompensationWalk {
  readonly watched: Undoables;
}

/** Walks one part after another, within the limits. */
function walkerOf(graph: FlowGraph, { each, total }: WalkLimits): (watched: Undoables) => Part {
  let rest = total;
  return (watched) => {
    const walked = walkCompensations(graph, watched, Math.min(each, rest));
    rest -= walked.states;
    return { watched, ...walked };
  };
}

/** The groups of several actions in the parts that reached the limit of one walk. */
function sharingIn(parts: readonly Part[], { each }: WalkLimits): CompensationCheck["sharing"] {
  const stopped = parts.filter(({ isTooLarge, states }) => isTooLarge && states === each);
  const groups = groupsByUndo(new Map(stopped.flatMap(({ watched }) => [...watched])));
  return new Map([...groups].filter(([, group]) => group.size > 1));
}

/** What the walks over the parts find. Once a group is too large the flow is refused, and no order is looked at. */
export function walkParts(
  graph: FlowGraph,
  undoables: Undoables,
  limits: WalkLimits = LIMITS,
): CompensationCheck {
  const walk = walkerOf(graph, limits);
  const groups = groupsByUndo(undoables);
  const alone = [...groups.values()].map(walk);
  const isStopped = alone.some(({ isTooLarge }) => isTooLarge);
  const undone = [...groups].filter(([undo]) => graph.nodes.has(undo)).map(([, group]) => group);
  const pairs = isStopped ? [] : pairsOf(undone).map(walk);
  const parts = [...alone, ...pairs];
  return {
    findings: [
      ...alone.flatMap(({ findings }) => findings),
      ...pairs
        .flatMap(({ findings }) => findings)
        .filter(({ kind }) => kind === CompensationFindingKind.OutOfOrder),
    ],
    isTooLarge: parts.some(({ isTooLarge }) => isTooLarge),
    sharing: sharingIn(parts, limits),
  };
}

/** Every finding about `undoables`: of one walk over all of them or, when that is too large, of its parts. */
export function checkCompensations(graph: FlowGraph, undoables: Undoables): CompensationCheck {
  const { findings, isTooLarge } = walkCompensations(graph, undoables);
  return isTooLarge
    ? walkParts(graph, undoables)
    : { findings, isTooLarge: false, sharing: NOBODY };
}
