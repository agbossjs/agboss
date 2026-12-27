import { definedOf } from "../../infrastructure/clock.js";
import { ComponentKind } from "../runtime/records.js";
import type { ComponentName } from "../registry.js";
import {
  committing,
  enteringSidePath,
  isRepeatedIn,
  opening,
  startingAt,
  stateKey,
  stillOpen,
  undoableOf,
  undoing,
  type SidePathEntry,
  type Undoables,
  type WalkState,
} from "./compensation-state.js";
import { EdgeKind, outgoingEdges, type FlowEdge, type FlowGraph } from "./flow-graph.js";
import { launchLabel } from "./join-groups.js";

/**
 * The paths of a workflow with its undoable actions open (#339): a breadth-first walk over the states of
 * `compensation-state.ts`, so the first path found to a state is a shortest one.
 * An undoable action opens when it succeeds (any edge but its `.onError`), and closes when its
 * committing action succeeds or its undo action runs (whether the undo then succeeds or not — a
 * failed undo is the side path's own `.onError`); one that may be open several times is not closed by
 * one undo (#1756). Entering an `.onError` side path
 * records the actions open there: they must be undone, newest first, before a finish. A join opens
 * the launch's undoable action branches; a failed join's finished branches are undone
 * automatically (#340), so its side path owes only what was open before the launch.
 */

export enum CompensationFindingKind {
  Uncompensated = "uncompensated",
  Uncommitted = "uncommitted",
  OutOfOrder = "out-of-order",
}

export type CompensationFinding =
  | {
      readonly kind: CompensationFindingKind.Uncompensated;
      readonly sidePath: SidePathEntry;
      readonly finish: ComponentName;
      /** Open maybe several times: one visit of the undo action is not the undo of every run. */
      readonly isRepeated: boolean;
      /** The actions still open, newest first. */
      readonly missing: readonly ComponentName[];
    }
  | {
      readonly kind: CompensationFindingKind.Uncommitted;
      readonly action: ComponentName;
      readonly finish: ComponentName;
      /** As above: a run of it may still be open. */
      readonly isRepeated: boolean;
      readonly path: readonly ComponentName[];
    }
  | {
      readonly kind: CompensationFindingKind.OutOfOrder;
      /** The older action, undone first. */
      readonly older: ComponentName;
      /** The newer one, undone after it. */
      readonly newer: ComponentName;
      readonly path: readonly ComponentName[];
    };

export interface CompensationWalk {
  /** In the order found. */
  readonly findings: readonly CompensationFinding[];
  /** `maxStates` were seen and another came: the findings are not all there are. */
  readonly isTooLarge: boolean;
  /** How many states were seen. */
  readonly states: number;
}

/** Past this many states a walk stops. */
export const MAX_STATES = 20_000;

/** What a side path entered before still owes at the finish: the actions open once, and those maybe open several times. */
function uncompensatedAt(
  state: WalkState,
  sidePath: SidePathEntry,
): readonly CompensationFinding[] {
  const still = new Set(stillOpen(state));
  // Stryker disable next-line MethodExpression: equivalent: closing removes an action from sidePath.owed via owingNoMore, so sidePath.owed is always a subset of stillOpen(state)
  const missing = sidePath.owed.filter((name) => still.has(name));
  return [false, true].flatMap((isRepeated) => {
    const some = missing.filter((name) => isRepeatedIn(state, name) === isRepeated);
    if (some.length === 0) return [];
    const kind = CompensationFindingKind.Uncompensated;
    return [{ kind, sidePath, finish: state.node, isRepeated, missing: some }];
  });
}

/** What a finish owes: the side paths' open actions, and the open actions a committer commits. */
function finishing(state: WalkState, undoables: Undoables): readonly CompensationFinding[] {
  const owed = new Set(state.sidePaths.flatMap((sidePath) => sidePath.owed));
  const uncommitted = stillOpen(state).filter(
    (name) => !owed.has(name) && undoableOf(undoables, name).committer !== undefined,
  );
  return [
    ...state.sidePaths.flatMap((sidePath) => uncompensatedAt(state, sidePath)),
    ...uncommitted.map((action) => ({
      kind: CompensationFindingKind.Uncommitted as const,
      action,
      finish: state.node,
      isRepeated: isRepeatedIn(state, action),
      path: state.path,
    })),
  ];
}

/** What a finding says of one action, but not whether it is open once or several times. */
const claimOf = (finding: CompensationFinding, action: ComponentName): string =>
  JSON.stringify([
    finding.kind,
    finding.kind === CompensationFindingKind.Uncompensated && finding.sidePath.label,
    finding.kind !== CompensationFindingKind.OutOfOrder && finding.finish,
    action,
  ]);

/** The findings without what one path says of an action open several times and another of it open once. */
function withoutDoubled(found: readonly CompensationFinding[]): readonly CompensationFinding[] {
  const single = new Set(
    found.flatMap((finding) => {
      // Stryker disable next-line ArrayDeclaration: equivalent: a string sentinel is never a JSON claimOf(...) key
      if (finding.kind === CompensationFindingKind.OutOfOrder || finding.isRepeated) return [];
      const actions =
        finding.kind === CompensationFindingKind.Uncommitted ? [finding.action] : finding.missing;
      return actions.map((action) => claimOf(finding, action));
    }),
  );
  return found.flatMap((finding): readonly CompensationFinding[] => {
    if (finding.kind === CompensationFindingKind.OutOfOrder || !finding.isRepeated)
      return [finding];
    if (finding.kind === CompensationFindingKind.Uncommitted)
      return single.has(claimOf(finding, finding.action)) ? [] : [finding];
    const missing = finding.missing.filter((action) => !single.has(claimOf(finding, action)));
    return missing.length === 0 ? [] : [{ ...finding, missing }];
  });
}

function sidePathLabel(edge: FlowEdge): string {
  const caught = definedOf(
    edge.error,
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "a side path's edge names the class it catches",
  );
  if (edge.kind === EdgeKind.Error)
    return `.onError(${caught.name}, …) side path after ${edge.from}`;
  const launch = definedOf(
    edge.launch,
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "a join error edge names its launch",
  );
  return `.onError(${caught.name}, …) side path after the join of ${launchLabel(launch)}`;
}

/**
 * What a join edge opens (#1284): every undoable branch of the launch — and, on the edge of one
 * `.onGroup([A, B], …)`, only the targets of that group: the other branches did not count on this
 * path, so what they did is not owed by it (undoing a completed-but-excluded branch is the join's, #1281b).
 */
function joinedBy(edge: FlowEdge): readonly ComponentName[] {
  const { group } = definedOf(
    edge.join,
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "a join edge names what its branches give",
  );
  const { branches: launched } = definedOf(
    edge.launch,
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "a join edge names its launch",
  );
  const branches = launched.map((branch) => branch.node);
  if (group === undefined) return branches;
  const targets = new Set(group.targets);
  return branches.filter((node) => targets.has(node));
}

/**
 * Whether a join opens `action` maybe several times: an item each, copies, or beside a branch with the same undo action and
 * another committer — branches end in any order, so nobody knows whose entry a visit of that undo closes.
 */
function isSeveralAt(
  edge: FlowEdge,
  action: ComponentName,
  joined: readonly ComponentName[],
  undoables: Undoables,
): boolean {
  // Stryker disable next-line OptionalChaining: equivalent: joinedBy already asserted edge.launch is defined on every Join edge
  if (edge.launch?.items !== undefined) return true;
  // Stryker disable next-line OptionalChaining: equivalent: joinedBy already asserted edge.launch is defined on every Join edge
  if (edge.launch?.branches.some(({ node, copies }) => node === action && copies > 1)) return true;
  const own = undoables.get(action);
  return joined.some((name) => {
    const other = undoables.get(name);
    return other?.compensator === own?.compensator && other?.committer !== own?.committer;
  });
}

/** Leaving `state.node` along `edge`: what succeeded opens or commits, a side path owes the rest. */
function leaving(state: WalkState, edge: FlowEdge, undoables: Undoables): WalkState {
  let next = state;
  if (edge.kind !== EdgeKind.Error)
    next = committing(opening(next, state.node, undoables), undoables);
  if (edge.kind === EdgeKind.Join) {
    const joined = joinedBy(edge);
    for (const node of joined)
      next = opening(next, node, undoables, isSeveralAt(edge, node, joined, undoables));
  }
  if (edge.kind === EdgeKind.Error || edge.kind === EdgeKind.JoinError)
    next = enteringSidePath(next, sidePathLabel(edge));
  return { ...next, node: edge.to, path: [...next.path, edge.to] };
}

/** Every finding of the walk, and whether it saw every state. */
export function walkCompensations(
  graph: FlowGraph,
  undoables: Undoables,
  maxStates = MAX_STATES,
): CompensationWalk {
  const found: CompensationFinding[] = [];
  const edges = outgoingEdges(graph);
  const seen = new Set<string>();
  const queue = graph.starts.map(startingAt);
  for (let arrived = queue.shift(); arrived !== undefined; arrived = queue.shift()) {
    const key = stateKey(arrived);
    if (seen.has(key)) continue;
    if (seen.size >= maxStates)
      return { findings: withoutDoubled(found), isTooLarge: true, states: seen.size };
    seen.add(key);
    const { state, outOfOrder } = undoing(arrived, undoables);
    for (const [older, newer] of outOfOrder)
      found.push({ kind: CompensationFindingKind.OutOfOrder, older, newer, path: state.path });
    const { kind } = definedOf(
      graph.nodes.get(state.node),
      // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
      "a path walks the graph's nodes",
    );
    if (kind === ComponentKind.WorkflowFinish) found.push(...finishing(state, undoables));
    // a finish has no edge out
    for (const edge of edges.get(state.node) ?? [])
      if (edge.kind !== EdgeKind.Launch) queue.push(leaving(state, edge, undoables));
  }
  return { findings: withoutDoubled(found), isTooLarge: false, states: seen.size };
}
