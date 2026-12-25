import { definedOf } from "../../infrastructure/clock.js";
import type { ComponentName } from "../registry.js";
import type { UndoableAction } from "./compensation.js";

/**
 * What the compensation walk knows at a node (#339, #1756): the undoable actions open there, by name, and the side paths that
 * owe them. The runtime opens one entry for each visit of an action and a visit of the undo action closes the newest only
 * (`closedByAction`), so a name alone does not say how many entries are open: `several` are the actions open maybe more than
 * once, `left` those an undo has run for while an entry may still be open.
 */

/** A side path entered with undoable actions open. */
export interface SidePathEntry {
  /** `.onError(StepError, …) side path after offer-letter-agent`. */
  readonly label: string;
  readonly node: ComponentName;
  /** The actions open when it was entered, newest first, then those an undo may have left open. */
  readonly owed: readonly ComponentName[];
}

/** An older action undone while a newer one was still open: `[older, newer]`. */
export type EarlyUndo = readonly [ComponentName, ComponentName];

export interface WalkState {
  readonly node: ComponentName;
  /** Oldest first. */
  readonly open: readonly ComponentName[];
  /** The open actions with maybe more than one entry, sorted. */
  readonly several: readonly ComponentName[];
  /** Undone once, with maybe an entry still open, sorted; none of them is in `open`. */
  readonly left: readonly ComponentName[];
  readonly sidePaths: readonly SidePathEntry[];
  readonly earlyUndos: readonly EarlyUndo[];
  readonly path: readonly ComponentName[];
}

export type Undoables = ReadonlyMap<ComponentName, UndoableAction>;

/** The undoable action an open name stands for: only an undoable action is ever opened. */
export const undoableOf = (undoables: Undoables, name: ComponentName): UndoableAction =>
  definedOf(
    undoables.get(name),
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "an open action is an undoable action",
  );

export const startingAt = (node: ComponentName): WalkState => ({
  node,
  open: [],
  several: [],
  left: [],
  sidePaths: [],
  earlyUndos: [],
  path: [node],
});

const sidePathKey = (entry: SidePathEntry): string => JSON.stringify([entry.label, entry.owed]);

export const stateKey = (state: WalkState): string =>
  JSON.stringify([
    state.node,
    state.open,
    state.several,
    state.left,
    state.sidePaths.map(sidePathKey).sort(),
    state.earlyUndos.map((pair) => JSON.stringify(pair)).sort(),
  ]);

/** Every action an entry may be open of: the open ones, oldest first, then those an undo may have left. */
export const stillOpen = (state: WalkState): readonly ComponentName[] => [
  ...state.open,
  ...state.left,
];

/** Whether more than one entry of `action` may be open, or one may be although an undo of it ran. */
export const isRepeatedIn = (state: WalkState, action: ComponentName): boolean =>
  state.several.includes(action) || state.left.includes(action);

const without = (
  names: readonly ComponentName[],
  action: ComponentName,
): readonly ComponentName[] => names.filter((name) => name !== action);

const withName = (
  names: readonly ComponentName[],
  action: ComponentName,
): readonly ComponentName[] => [...without(names, action), action].sort();

/** The early undos without the pairs of `action`. */
const forgetting = (state: WalkState, action: ComponentName): readonly EarlyUndo[] =>
  state.earlyUndos.filter((pair) => !pair.includes(action));

/** The side paths without `action`: one that owes nothing more is dropped, and one that became equal to another. */
function owingNoMore(
  sidePaths: readonly SidePathEntry[],
  action: ComponentName,
): readonly SidePathEntry[] {
  const owing = sidePaths
    .map((entry) => ({ ...entry, owed: without(entry.owed, action) }))
    .filter(({ owed }) => owed.length > 0);
  return [...new Map(owing.map((entry) => [sidePathKey(entry), entry])).values()];
}

/** No entry of `action` is open any more, so no side path owes it: a later run of it is a new one (#1749). */
const closing = (state: WalkState, action: ComponentName): WalkState => ({
  ...state,
  open: without(state.open, action),
  several: without(state.several, action),
  left: without(state.left, action),
  sidePaths: owingNoMore(state.sidePaths, action),
  // an action only in `left` was undone once already: that undo came too early or not, whatever commits the rest
  earlyUndos: state.open.includes(action) ? forgetting(state, action) : state.earlyUndos,
});

/** One entry of `action` is undone, and another may be open. */
const leavingOpen = (state: WalkState, action: ComponentName): WalkState => ({
  ...state,
  open: without(state.open, action),
  several: without(state.several, action),
  left: withName(state.left, action),
  earlyUndos: forgetting(state, action),
});

/** What the undo action `state.node` did: the state after it, and the undos that ran before their turn. */
export interface Undone {
  readonly state: WalkState;
  readonly outOfOrder: readonly EarlyUndo[];
}

/** The undo action `state.node` runs: it closes the newest entry it undoes. */
export function undoing(state: WalkState, undoables: Undoables): Undone {
  const isUndoneHere = (name: ComponentName): boolean =>
    undoableOf(undoables, name).compensator === state.node;
  const target = state.open.findLast(isUndoneHere);
  if (target === undefined) return { state, outOfOrder: [] };
  const newer = state.open.slice(state.open.indexOf(target) + 1);
  // the newest entry may be one of an action in `left` that has the same undo: then it is that one this visit closed
  const isLast = !state.several.includes(target) && !state.left.some(isUndoneHere);
  const undone = isLast ? closing(state, target) : leavingOpen(state, target);
  return {
    state: {
      ...undone,
      earlyUndos: [...undone.earlyUndos, ...newer.map((name): EarlyUndo => [target, name])],
    },
    outOfOrder: state.earlyUndos.filter((pair) => pair[1] === target),
  };
}

/** `action` succeeded: open, newest; with an entry open already — or opened several times at once — maybe several. */
export function opening(
  state: WalkState,
  action: ComponentName,
  undoables: Undoables,
  isSeveralAtOnce = false,
): WalkState {
  if (!undoables.has(action)) return state;
  const isSeveral = isSeveralAtOnce || stillOpen(state).includes(action);
  return {
    ...state,
    open: [...without(state.open, action), action],
    several: isSeveral ? withName(state.several, action) : state.several,
    left: without(state.left, action),
  };
}

/** `state.node` succeeded: every entry of the actions it commits is closed. */
export function committing(state: WalkState, undoables: Undoables): WalkState {
  const committed = stillOpen(state).filter(
    (name) => undoableOf(undoables, name).committer === state.node,
  );
  return committed.reduce(closing, state);
}

/** A side path is entered: it owes what is open. The same one with the same debt is kept once, so a loop ends. */
export function enteringSidePath(state: WalkState, label: string): WalkState {
  const owed = [...state.open.toReversed(), ...state.left];
  if (owed.length === 0) return state;
  const entry: SidePathEntry = { label, node: state.node, owed };
  const isKnown = state.sidePaths.some((known) => sidePathKey(known) === sidePathKey(entry));
  return isKnown ? state : { ...state, sidePaths: [...state.sidePaths, entry] };
}
