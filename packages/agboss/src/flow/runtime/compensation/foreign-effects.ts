import { EffectMaker, effectsOfStep } from "../../context/effect-makers.js";
import type { StepDescriptor } from "../../context/execution-context.js";
import type { VisitOfStep } from "../../../infrastructure/effect-undo.js";

/**
 * The effects of an undoable step that are not this execution's (#1621). A business key answers a call with what another
 * execution did under it: undoing the step would undo that one's work, a payment it made and still stands by. So a step whose
 * every effect is another execution's opens no undo, and one that has an effect of its own beside it is left to a person: its
 * undo action would undo both. The same holds in a fork, in two children of one tree and in two plain executions.
 */

/** An effect another execution made; without `executionId` the store does not say who did. */
export interface ForeignEffect {
  readonly name: string;
  readonly executionId?: string | undefined;
}

/** An effect another step of the same execution made, or got too and asked first to undo: only that step's undo is for it. */
export interface EffectOfOtherStep {
  readonly name: string;
  /** The step that made it or asked first, and the undo action that undoes it; without one that step declares no undo. */
  readonly undo?: string | undefined;
  readonly step?: string | undefined;
  readonly visitNumber?: number | undefined;
  readonly itemIndex?: number | undefined;
}

/** An effect other executions were given and rely on. */
export interface EffectReliedOn {
  readonly name: string;
  readonly executionIds: readonly string[];
  /** How often it was given to an execution the record had no room to name: up to so many more. */
  readonly unlisted?: number | undefined;
  /** The other visits of the step's own execution that were given it, and still stand. */
  readonly visits?: readonly VisitOfStep[] | undefined;
  /** How often it was given to such a visit the record had no room to name. */
  readonly unlistedVisits?: number | undefined;
}

/** Whose the effects of a step are whose undo action was skipped (#1621): names and ids only. */
export interface SkippedUndo {
  /** The effects another step of the execution got too: that step's undo is the only one that runs for them. */
  readonly otherSteps: readonly EffectOfOtherStep[];
  /** The effects another execution made. */
  readonly others: readonly ForeignEffect[];
}

/** What of a step's effects is whose: names and ids only. */
export interface MixedEffects {
  /** The step's own effects: nothing undoes them. */
  readonly own: readonly string[];
  /** The effects its undo action would undo for another execution. */
  readonly others: readonly ForeignEffect[];
  /** The effects another step of the execution undoes. */
  readonly otherSteps?: readonly EffectOfOtherStep[] | undefined;
  /** Its own effects other executions rely on. */
  readonly reliedOn?: readonly EffectReliedOn[] | undefined;
  /** Its own effects whose record expired: who was given them cannot be said any more. */
  readonly expired?: readonly string[] | undefined;
  /** Its own calls that are still pending: whether they took effect is not known. */
  readonly pending?: readonly string[] | undefined;
}

/** How many effects of each side are named. */
export const NAMED_MAX = 10;

export const foreignOf = ({ name, executionId }: ForeignEffect): ForeignEffect =>
  executionId === undefined ? { name } : { name, executionId };

/** One of each, in the order first seen. */
const distinct = <T>(all: readonly T[]): readonly T[] => [
  ...new Map(all.map((one) => [JSON.stringify(one), one])).values(),
];

/** The effects of the step that are not, or may not be, its execution's own; `undefined` when every one it noted is. */
export function foreignEffectsOf(step: StepDescriptor): MixedEffects | undefined {
  const effects = effectsOfStep(step);
  const others = effects.filter(({ maker }) => maker !== EffectMaker.Own);
  if (others.length === 0) return undefined;
  const own = effects.filter(({ maker }) => maker === EffectMaker.Own).map(({ name }) => name);
  // one whose maker is not known is named first: it is never cut off, for it decides (`isMixed`)
  const unknownFirst = [
    ...others.filter(({ maker }) => maker === EffectMaker.Unknown),
    ...others.filter(({ maker }) => maker === EffectMaker.Other),
  ];
  return {
    own: distinct(own).slice(0, NAMED_MAX),
    others: distinct(unknownFirst.map(foreignOf)).slice(0, NAMED_MAX),
  };
}

/** Whether the step may have an effect of its own: neither undone, for that would undo another's too, nor forgotten. */
export const isMixed = ({ own, others }: MixedEffects): boolean =>
  own.length > 0 || others.some(({ executionId }) => executionId === undefined);

/** Whether every effect of the step is another execution's: its undo is skipped, and the record says so. */
export const isAllForeign = (foreign: MixedEffects | undefined): foreign is MixedEffects =>
  foreign !== undefined && !isMixed(foreign);

const foreignText = ({ name, executionId }: ForeignEffect): string =>
  executionId === undefined
    ? `${name}, made by an execution the store does not name`
    : `${name}, made by execution ${executionId}`;

/** A visit in words. */
const visitText = ({ nodeId, visitNumber, itemIndex }: VisitOfStep): string =>
  `${nodeId} (visit ${String(visitNumber)}${itemIndex === undefined ? "" : `, item ${String(itemIndex)}`})`;

function otherStepText({
  name,
  undo,
  step,
  visitNumber = 1,
  itemIndex,
}: EffectOfOtherStep): string {
  if (step === undefined) return `${name}, which another step of the execution undoes`;
  const visit = visitText({ nodeId: step, visitNumber, itemIndex });
  return undo === undefined
    ? `${name}, which ${visit} made`
    : `${name}, which ${undo} undoes for ${visit}`;
}

/** Who relies on the effect, in words. */
export function reliantsText(relied: EffectReliedOn): string {
  const { executionIds, unlisted = 0, visits = [], unlistedVisits = 0 } = relied;
  return [
    ...executionIds,
    ...(unlisted === 0 ? [] : [`up to ${String(unlisted)} more executions`]),
    ...visits.map(visitText),
    ...(unlistedVisits === 0 ? [] : [`up to ${String(unlistedVisits)} more visits`]),
  ].join(", ");
}

const reliedText = (relied: EffectReliedOn): string =>
  `${relied.name}, which ${reliantsText(relied)} relies on`;

/** The effects in words. */
export function mixedText(effects: MixedEffects): string {
  const { own, others, otherSteps = [], reliedOn = [], expired = [], pending = [] } = effects;
  const theirs = [...others.map(foreignText), ...otherSteps.map(otherStepText)];
  return [
    `its own effects: ${own.length === 0 ? "none known" : own.join(", ")}`,
    ...(theirs.length === 0 ? [] : [`not its own: ${theirs.join("; ")}`]),
    ...reliedOn.map(reliedText),
    ...expired.map((name) => `${name}, whose record expired, so nobody can say who relies on it`),
    ...pending.map((name) => `${name}, which is still pending`),
  ].join("; ");
}
