import { mixedText, type MixedEffects } from "./foreign-effects.js";
import { keptMixedOf, TEXT_MAX, treeValueOf } from "./mixed-kept.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
  ExecutionTreeValue,
} from "../../../infrastructure/execution-tree.repository.js";

/**
 * The effects of a tree nobody can tell the outcome of (#1850): undoable actions that were under way when the instance that
 * ran them was lost. Kept under the tree's reserved keys before the row of the child they belong to goes, so that whoever
 * ends the tree — this instance, or the next one after a crash — holds it instead of forgetting them. Names and ids only,
 * bounded in number and length: never an input, never a value.
 */

/** One effect whose outcome is not known, as a held execution lists it. */
export interface UnknownEffect {
  /** The action's name; the child's workflow when it is not known which of its actions ran. */
  readonly name: string;
  /** The execution it belongs to: the root's id, or a child's. */
  readonly executionId?: string | undefined;
  /** The step that ran it and its visit, `pay-action:1`, when it is known which one was cut off. */
  readonly step?: string | undefined;
  /** The id of the call, for an effect that is a call. */
  readonly callId?: string | undefined;
  /**
   * The call `callId` was carried out, its execution was cancelled, and what undoes it could not be learned from the step
   * (#1843): a person undoes it and stops the execution. A lift tries once more.
   */
  readonly needsUndoByHand?: true | undefined;
  /** How often the framework ran the call's step again, by itself, to ask the other system (#1843): three times at most. */
  readonly timesAsked?: number | undefined;
  /**
   * The step succeeded, and its undo was not run because it would undo another execution's work too (#1621): whose its
   * effects are. Absent: the instance that ran it was lost, or a call's outcome is unknown.
   */
  readonly mixed?: MixedEffects | undefined;
}

/** Whether the effect is a call somebody can settle: the tree goes on by itself once each is. */
export const isToSettle = ({ callId, needsUndoByHand, mixed }: UnknownEffect): boolean =>
  callId !== undefined && needsUndoByHand !== true && mixed === undefined;

/** An effect as the tree keeps it: what only the framework reads of it is left out of what a person is shown. */
export interface KeptEffect extends UnknownEffect {
  /** Which loss of its step it is of, from 1: one more after a lift is news. Absent: not known, it may be any of them. */
  readonly run?: number | undefined;
  /**
   * The idempotency key of the step a call is of, when an undo depends on how the call ended (#1843): the step's action has
   * one, or the step is itself an undo. None: a cancel has nothing to do for the call, whatever became of it.
   */
  readonly undoOf?: string | undefined;
  /** The call of an action whose `recovery` asks the other system: its step, run again, may learn how the call ended (#1843). */
  readonly isAskable?: true | undefined;
}

/** The effect without what only the framework reads. */
export const shownEffect = ({
  name,
  executionId,
  step,
  callId,
  needsUndoByHand,
  mixed,
}: KeptEffect): UnknownEffect => ({
  name,
  ...(executionId === undefined ? {} : { executionId }),
  ...(step === undefined ? {} : { step }),
  ...(callId === undefined ? {} : { callId }),
  ...(needsUndoByHand === undefined ? {} : { needsUndoByHand }),
  ...(mixed === undefined ? {} : { mixed }),
});

/**
 * What the end of a tree is held for: every effect of unknown outcome — of a cancelled tree without the calls no undo depends
 * on, since the cancel would do nothing for them whatever became of them (#1843).
 */
export const owedAtEnd = (
  effects: readonly KeptEffect[],
  isCancelled: boolean,
): readonly KeptEffect[] =>
  isCancelled
    ? effects.filter(
        ({ callId, undoOf, needsUndoByHand }) =>
          callId === undefined || undoOf !== undefined || needsUndoByHand === true,
      )
    : effects;

/** How many effects one list holds — a lost execution with more has more lists, none is dropped — and how long a name or an id is kept. */
export const UNKNOWN_EFFECTS_MAX = 20;

/** The key of the tree's nth list of unknown effects: a lost execution has one, and another for what is found of it later. */
const effectsKeyOf = (place: number): string => `@agboss/effects-unknown/${String(place)}`;

/** The key that says the hold for the first `count` lists was raised: a lift after it acknowledges them. */
const toldKeyOf = (count: number): string => `@agboss/effects-told/${String(count)}`;

/** Where the effects are kept: the tree's keys. */
export interface UnknownEffectsAt {
  readonly trees: Pick<ExecutionTreeRepository, "findByIdInTree" | "saveIfAbsentInTree">;
  readonly tree: ExecutionTree;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const cut = (text: string): string => text.slice(0, TEXT_MAX);

const placeOf = (effect: Readonly<Record<string, unknown>>) => ({
  ...(typeof effect.executionId === "string" ? { executionId: effect.executionId } : {}),
  ...(typeof effect.step === "string" ? { step: effect.step } : {}),
  ...(typeof effect.callId === "string" ? { callId: effect.callId } : {}),
});

const flagsOf = (effect: Readonly<Record<string, unknown>>) => {
  const mixed = keptMixedOf(effect.mixed);
  return {
    ...(typeof effect.run === "number" ? { run: effect.run } : {}),
    ...(mixed === undefined ? {} : { mixed }),
    ...(typeof effect.undoOf === "string" ? { undoOf: effect.undoOf } : {}),
    ...(effect.needsUndoByHand === true ? { needsUndoByHand: true as const } : {}),
    ...(effect.isAskable === true ? { isAskable: true as const } : {}),
  };
};

/** One kept effect parsed from stored JSON, or `undefined` when invalid. */
function effectFrom(effect: unknown): KeptEffect | undefined {
  if (!isRecord(effect) || typeof effect.name !== "string") return undefined;
  return { name: effect.name, ...placeOf(effect), ...flagsOf(effect) };
}

/** The effects a key's value lists (the store's boundary: checked, not cast). */
function effectsIn(value: ExecutionTreeValue | undefined): readonly KeptEffect[] {
  const effects: unknown = isRecord(value) ? value.effects : undefined;
  if (!Array.isArray(effects)) return [];
  return effects.flatMap((effect: unknown): readonly KeptEffect[] => {
    const parsed = effectFrom(effect);
    return parsed === undefined ? [] : [parsed];
  });
}

/** The tree's lists, in the order they were kept. */
async function listsOf({ trees, tree }: UnknownEffectsAt): Promise<readonly ExecutionTreeValue[]> {
  const lists: ExecutionTreeValue[] = [];
  for (;;) {
    const value = await trees.findByIdInTree(tree, effectsKeyOf(lists.length));
    if (value === undefined) return lists;
    lists.push(value);
  }
}

/** The effects as they are told: a step that was lost more than once is named once. */
function toldOf(effects: readonly KeptEffect[]): readonly UnknownEffect[] {
  const named = new Set<string>();
  return effects.flatMap(({ run, ...effect }) => {
    if (run === undefined) return [effect];
    const which = JSON.stringify([effect.name, effect.executionId, effect.step, effect.callId]);
    const isNamed = named.has(which);
    named.add(which);
    return isNamed ? [] : [effect];
  });
}

/** The tree's unknown effects, and how many lists they come from. */
export async function unknownEffectsOf(
  at: UnknownEffectsAt,
): Promise<{ readonly effects: readonly KeptEffect[]; readonly count: number }> {
  const lists = await listsOf(at);
  return { effects: toldOf(lists.flatMap(effectsIn)), count: lists.length };
}

/** Whether two names may be of one effect: a name without its step may be of any step of its execution. */
export const isSame = (one: KeptEffect, other: KeptEffect): boolean =>
  one.name === other.name &&
  one.executionId === other.executionId &&
  one.callId === other.callId &&
  one.needsUndoByHand === other.needsUndoByHand &&
  (one.run === other.run || other.run === undefined) &&
  // one lost and one of mixed effects are two things to look at (#1621)
  JSON.stringify(one.mixed) === JSON.stringify(other.mixed) &&
  (one.step === other.step || one.step === undefined || other.step === undefined);

/** The effects of `next` that `known` does not name yet: two of one name are two. */
function newIn<TEffect extends KeptEffect>(
  known: readonly KeptEffect[],
  next: readonly TEffect[],
): readonly TEffect[] {
  const rest = [...known];
  return next.filter((effect) => {
    const place = rest.findIndex((each) => isSame(each, effect));
    if (place >= 0) rest.splice(place, 1);
    return place < 0;
  });
}

/** Keeps the unknown effects of one lost execution: once however often it is found lost, what is new added to what is named. Whether something was. */
export async function keepUnknownEffects(
  at: UnknownEffectsAt,
  lostExecutionId: string,
  effects: readonly KeptEffect[],
): Promise<boolean> {
  const found = effects.map(
    ({ name, executionId, step, callId, run, mixed, undoOf, ...marks }) => ({
      name: cut(name),
      ...(executionId === undefined ? {} : { executionId: cut(executionId) }),
      ...(step === undefined ? {} : { step: cut(step) }),
      ...(callId === undefined ? {} : { callId: cut(callId) }),
      ...(run === undefined ? {} : { run }),
      ...(mixed === undefined ? {} : { mixed: keptMixedOf(mixed) }),
      ...(undoOf === undefined ? {} : { undoOf }),
      ...(marks.needsUndoByHand === undefined ? {} : { needsUndoByHand: marks.needsUndoByHand }),
      ...(marks.isAskable === undefined ? {} : { isAskable: marks.isAskable }),
    }),
  );
  let isNew = false;
  for (;;) {
    const lists = await listsOf(at);
    const own = lists.filter((list) => isRecord(list) && list.of === lostExecutionId);
    const missing = newIn(own.flatMap(effectsIn), found);
    if (missing.length === 0) return isNew;
    // written or lost to another instance's list: read again, until every one of them stands in a list
    const value = { of: lostExecutionId, effects: missing.slice(0, UNKNOWN_EFFECTS_MAX) };
    if (await at.trees.saveIfAbsentInTree(at.tree, effectsKeyOf(lists.length), treeValueOf(value)))
      isNew = true;
  }
}

/** The hold for the tree's unknown effects stands: written after it was raised, so that a crash before it holds again. */
export async function markEffectsTold(at: UnknownEffectsAt): Promise<void> {
  const { length } = await listsOf(at);
  if (length > 0) await at.trees.saveIfAbsentInTree(at.tree, toldKeyOf(length), true);
}

/** Whether a hold was raised for every list the tree has. */
export const areEffectsTold = async (at: UnknownEffectsAt, count: number): Promise<boolean> =>
  (await at.trees.findByIdInTree(at.tree, toldKeyOf(count))) !== undefined;

/**
 * The tree's effects no operator has acknowledged: none once a hold was raised for all of them and lifted. `isStanding` says
 * whether that hold still stands.
 */
export async function unacknowledgedEffects(
  at: UnknownEffectsAt,
  isStanding: () => Promise<boolean>,
): Promise<readonly KeptEffect[]> {
  const { effects, count } = await unknownEffectsOf(at);
  if (count === 0) return [];
  return !(await isStanding()) && (await areEffectsTold(at, count)) ? [] : effects;
}

/** The effects in one line: each action or call and the execution it belongs to. */
export const namedEffects = (effects: readonly UnknownEffect[]): string =>
  effects
    .map(({ name, executionId, step, callId, timesAsked, mixed }) =>
      [
        name,
        ...(callId === undefined ? [] : [`(call ${callId})`]),
        ...(executionId === undefined ? [] : [`of ${executionId}`]),
        ...(step === undefined ? [] : [`(step ${step})`]),
        ...(timesAsked === undefined ? [] : [`(asked again: ${String(timesAsked)})`]),
        ...(mixed === undefined ? [] : [`(${mixedText(mixed)})`]),
      ].join(" "),
    )
    .join(", ");
