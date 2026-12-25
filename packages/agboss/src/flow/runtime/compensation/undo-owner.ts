import { isSameVisit, visitOf, type VisitOfStep } from "../../../infrastructure/effect-undo.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../compensation.js";
import type { KeyedEffect } from "../../context/keyed-effects.js";
import { NO_UNDO } from "./entry-status.js";
import type { EffectOfOtherStep } from "./foreign-effects.js";

/**
 * Whose an effect is among the visits of one execution (#1621): the visit's that made it. Another one that was given it again owes
 * nothing, and its undo reaches nothing. Every place that undoes something asks here; none takes the newest entry instead.
 */

/** The visit the entry is of. */
const visitOfEntry = ({ compensated }: CompensationEntry): VisitOfStep => visitOf(compensated);

const digestsOf = ({ businessKey, previousBusinessKey }: KeyedEffect): readonly string[] =>
  previousBusinessKey === undefined ? [businessKey] : [businessKey, previousBusinessKey];

/** One effect: the same call under the same key, also when the secret was replaced between the two. */
const isSameEffect = (one: KeyedEffect, other: KeyedEffect): boolean =>
  one.kind === other.kind &&
  one.name === other.name &&
  digestsOf(one).some((digest) => digestsOf(other).includes(digest));

/** Whether `one` was given the very effect that `madeBy` made. */
const gotAgain = (one: CompensationEntry, effect: KeyedEffect, madeBy: VisitOfStep): boolean =>
  one.effects?.keyed.some(
    (kept) =>
      kept.madeBy !== undefined && isSameVisit(kept.madeBy, madeBy) && isSameEffect(kept, effect),
  ) === true;

const namedAs = (name: string, owner: CompensationEntry): EffectOfOtherStep => ({
  name,
  // none when its action declares no undo: the effect stands
  undo: owner.compensator === NO_UNDO ? undefined : owner.compensator,
  step: owner.action,
  visitNumber: owner.compensated.visitNumber,
  itemIndex: owner.compensated.itemIndex,
});

/** Whose an effect is when it is another visit's. */
export interface OtherOwner {
  readonly step: EffectOfOtherStep;
  /** Nothing says how the visit that made it ended: it may stand, or have failed and left the effect to this one. */
  readonly isUnsure?: true;
}

/** What the entries tell of an effect: the entry whose it is; `"unknown"`: the visit that made it left none. */
type FoundOwner = CompensationEntry | "unknown";

/**
 * The entry `effect` of `entry` belongs to, made by `madeBy`; the entry itself when it is its own. A visit that succeeded keeps what
 * it made, whether its action declares an undo or not. One that failed is not undone itself: the first later visit that was given
 * the effect and ended well has it then.
 */
function ownerAmong(
  entries: readonly CompensationEntry[],
  entry: CompensationEntry,
  { effect, madeBy }: { readonly effect: KeyedEffect; readonly madeBy: VisitOfStep },
): FoundOwner {
  const others = entries.filter(
    (one) => one.executionId === entry.executionId && one.key !== entry.key,
  );
  const maker = others.find((one) => isSameVisit(visitOfEntry(one), madeBy));
  if (maker === undefined) return "unknown";
  if (maker.isFailedStep !== true) return maker;
  const heir = others
    .filter(
      (one) =>
        one.isFailedStep !== true && one.sequence < entry.sequence && gotAgain(one, effect, madeBy),
    )
    .toSorted((first, second) => first.sequence - second.sequence)
    .at(0);
  return heir ?? entry;
}

/** The other visit whose undo is the one for `effect` of `entry`; `undefined`: it is the entry's own. */
export function ownerOf(
  effect: KeyedEffect,
  entry: CompensationEntry,
  entries: readonly CompensationEntry[],
): OtherOwner | undefined {
  const { madeBy, keptBy, name } = effect;
  if (keptBy !== undefined) return { step: keptBy };
  if (madeBy === undefined) return undefined;
  const owner = ownerAmong(entries, entry, { effect, madeBy });
  if (owner === "unknown") {
    const { nodeId: step, visitNumber, itemIndex } = madeBy;
    return { step: { name, step, visitNumber, itemIndex }, isUnsure: true };
  }
  return owner.key === entry.key ? undefined : { step: namedAs(name, owner) };
}

/**
 * The entries a child's finish moves up to its parent. The parent holds the moved ones only, so each effect says there what the
 * child's own entries tell now: the visit whose it is when that one's entry stays behind, or the moved one that has it.
 */
export function withKeptOwners(
  moving: readonly CompensationEntry[],
  all: readonly CompensationEntry[],
): readonly CompensationEntry[] {
  const along = new Set(moving.map(({ key }) => key));
  const kept = (entry: CompensationEntry, effect: KeyedEffect): KeyedEffect => {
    const { madeBy, ...own } = effect;
    if (madeBy === undefined || effect.keptBy !== undefined) return effect;
    const owner = ownerAmong(all, entry, { effect, madeBy });
    if (owner === "unknown") return effect;
    // the one that made it failed, and its entry stays: the effect is this visit's from now on
    if (owner.key === entry.key) return own;
    return along.has(owner.key)
      ? { ...own, madeBy: visitOfEntry(owner) }
      : { ...effect, keptBy: namedAs(effect.name, owner) };
  };
  return moving.map((entry) => {
    const { effects } = entry;
    if (effects === undefined) return entry;
    return {
      ...entry,
      effects: { ...effects, keyed: effects.keyed.map((effect) => kept(entry, effect)) },
    };
  });
}

/** The effects of the entry, when other visits made every one: its undo reaches nothing. `undefined`: it owes something, or may. */
export function onlyReplayed(
  entry: CompensationEntry,
  entries: readonly CompensationEntry[],
): readonly EffectOfOtherStep[] | undefined {
  const { effects, foreign } = entry;
  if (effects === undefined || effects.besides.length > 0 || foreign !== undefined)
    return undefined;
  const made = effects.keyed.filter(({ isDeclined }) => isDeclined !== true);
  const owners = made.flatMap((effect) => {
    const owner = ownerOf(effect, entry, entries);
    return owner === undefined || owner.isUnsure === true ? [] : [owner.step];
  });
  return made.length > 0 && owners.length === made.length ? owners : undefined;
}

/** The visits of the entry's execution that stand no more once `covers` is undone: itself, the failed and the undone ones too. */
export const fallenWith = (
  entry: CompensationEntry,
  entries: readonly CompensationEntry[],
  covers: (one: CompensationEntry) => boolean,
): readonly VisitOfStep[] => [
  visitOfEntry(entry),
  ...entries
    .filter(
      (one) =>
        one.executionId === entry.executionId &&
        (one.isFailedStep === true ||
          one.status === CompensationEntryStatus.Closed ||
          one.undoSkipped !== undefined ||
          covers(one)),
    )
    .map(visitOfEntry),
];
