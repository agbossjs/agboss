import type { VisitOfStep } from "../../../infrastructure/effect-undo.js";
import type { ExecutionTreeValue } from "../../../infrastructure/execution-tree.repository.js";
import type {
  EffectOfOtherStep,
  EffectReliedOn,
  ForeignEffect,
  MixedEffects,
} from "./foreign-effects.js";

/** What a held tree keeps of the effects a step's undo was not run for (#1621): written under a reserved key, read back checked. */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** How long a kept name or id is. */
export const TEXT_MAX = 200;

const listOf = <TOne>(value: unknown, read: (one: unknown) => TOne | undefined): readonly TOne[] =>
  Array.isArray(value) ? value.flatMap((one: unknown) => read(one) ?? []) : [];

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value.slice(0, TEXT_MAX) : undefined;

const countOf = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

/** The entries of `fields` that have a value. */
const present = <TFields extends object>(fields: TFields): TFields =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as TFields;

function foreignIn(one: unknown): ForeignEffect | undefined {
  const name = isRecord(one) ? textOf(one.name) : undefined;
  if (!isRecord(one) || name === undefined) return undefined;
  return present({ name, executionId: textOf(one.executionId) });
}

function otherStepIn(one: unknown): EffectOfOtherStep | undefined {
  const name = isRecord(one) ? textOf(one.name) : undefined;
  if (!isRecord(one) || name === undefined) return undefined;
  const { undo, step, visitNumber, itemIndex } = one;
  return present({
    name,
    undo: textOf(undo),
    step: textOf(step),
    visitNumber: countOf(visitNumber),
    itemIndex: countOf(itemIndex),
  });
}

function visitIn(one: unknown): VisitOfStep | undefined {
  if (!isRecord(one)) return undefined;
  const [nodeId, visitNumber] = [textOf(one.nodeId), countOf(one.visitNumber)];
  return nodeId === undefined || visitNumber === undefined
    ? undefined
    : present({ nodeId, visitNumber, itemIndex: countOf(one.itemIndex) });
}

const unlessEmpty = <TOne>(list: readonly TOne[]): readonly TOne[] | undefined =>
  list.length === 0 ? undefined : list;

function reliedIn(one: unknown): EffectReliedOn | undefined {
  const name = isRecord(one) ? textOf(one.name) : undefined;
  if (!isRecord(one) || name === undefined) return undefined;
  const executionIds = listOf(one.executionIds, textOf);
  return present({
    ...{ name, executionIds, unlisted: countOf(one.unlisted) },
    visits: unlessEmpty(listOf(one.visits, visitIn)),
    unlistedVisits: countOf(one.unlistedVisits),
  });
}

/**
 * The effects as a tree keeps them, and as it gives them back: the same form either way, texts cut to a length, so that two are
 * the same when their JSON is. `undefined`: the value is none.
 */
export function keptMixedOf(value: unknown): MixedEffects | undefined {
  if (!isRecord(value) || !Array.isArray(value.own) || !Array.isArray(value.others))
    return undefined;
  return present({
    own: listOf(value.own, textOf),
    others: listOf(value.others, foreignIn),
    otherSteps: unlessEmpty(listOf(value.otherSteps, otherStepIn)),
    reliedOn: unlessEmpty(listOf(value.reliedOn, reliedIn)),
    expired: unlessEmpty(listOf(value.expired, textOf)),
    pending: unlessEmpty(listOf(value.pending, textOf)),
  });
}

/** A list of kept effects as a value of the tree: plain JSON. */
export const treeValueOf = (value: object): ExecutionTreeValue =>
  JSON.parse(JSON.stringify(value)) as ExecutionTreeValue;
