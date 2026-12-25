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
}

/** An effect as it is kept. */
export interface KeptEffect extends UnknownEffect {
  /** Which loss of its step it is of, from 1: one more after a lift is news. Absent: not known, it may be any of them. */
  readonly run?: number | undefined;
}

/** How many effects one list holds — a lost execution with more has more lists, none is dropped — and how long a name or an id is kept. */
export const UNKNOWN_EFFECTS_MAX = 20;
const TEXT_MAX = 200;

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

/** The effects a key's value lists (the store's boundary: checked, not cast). */
function effectsIn(value: ExecutionTreeValue | undefined): readonly KeptEffect[] {
  const effects: unknown = isRecord(value) ? value.effects : undefined;
  if (!Array.isArray(effects)) return [];
  return effects.flatMap((effect: unknown): readonly KeptEffect[] => {
    if (!isRecord(effect) || typeof effect.name !== "string") return [];
    const { name, executionId, step, callId, run } = effect;
    return [
      {
        name,
        ...(typeof executionId === "string" ? { executionId } : {}),
        ...(typeof step === "string" ? { step } : {}),
        ...(typeof callId === "string" ? { callId } : {}),
        ...(typeof run === "number" ? { run } : {}),
      },
    ];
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
): Promise<{ readonly effects: readonly UnknownEffect[]; readonly count: number }> {
  const lists = await listsOf(at);
  return { effects: toldOf(lists.flatMap(effectsIn)), count: lists.length };
}

/**
 * Whether an effect that is named may be `next`: a name without its step may be of any step of its execution. One whose loss is not
 * known is of a loss that is named already; a loss with a number is known by that number only, or a later one would go unsaid.
 */
const isSame = (known: KeptEffect, next: KeptEffect): boolean =>
  known.name === next.name &&
  known.executionId === next.executionId &&
  known.callId === next.callId &&
  (known.run === next.run || next.run === undefined) &&
  (known.step === next.step || known.step === undefined || next.step === undefined);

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
  const found = effects.map(({ name, executionId, step, callId, run }) => ({
    name: cut(name),
    ...(executionId === undefined ? {} : { executionId: cut(executionId) }),
    ...(step === undefined ? {} : { step: cut(step) }),
    ...(callId === undefined ? {} : { callId: cut(callId) }),
    ...(run === undefined ? {} : { run }),
  }));
  let isNew = false;
  for (;;) {
    const lists = await listsOf(at);
    const own = lists.filter((list) => isRecord(list) && list.of === lostExecutionId);
    const missing = newIn(own.flatMap(effectsIn), found);
    if (missing.length === 0) return isNew;
    // written or lost to another instance's list: read again, until every one of them stands in a list
    const value = { of: lostExecutionId, effects: missing.slice(0, UNKNOWN_EFFECTS_MAX) };
    if (await at.trees.saveIfAbsentInTree(at.tree, effectsKeyOf(lists.length), value)) isNew = true;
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

/** The effects in one line: each action and the execution it belongs to. */
export const namedEffects = (effects: readonly UnknownEffect[]): string =>
  effects
    .map(({ name, executionId, step }) => {
      const whose = executionId === undefined ? name : `${name} of ${executionId}`;
      return step === undefined ? whose : `${whose} (step ${step})`;
    })
    .join(", ");
