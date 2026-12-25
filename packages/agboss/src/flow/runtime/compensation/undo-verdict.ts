import { UndoMark, undoerOf, type UndoMarkRequest } from "../../../infrastructure/effect-undo.js";
import type { CompensationEntry, SkippedUndo, StepEffects } from "../../compensation.js";
import type { KeyedEffect } from "../../context/keyed-effects.js";
import {
  foreignOf,
  type EffectOfOtherStep,
  type EffectReliedOn,
  type ForeignEffect,
  type MixedEffects,
} from "./foreign-effects.js";
import { fallenWith, ownerOf } from "./undo-owner.js";
import { markedFor, type Marked, type MarkSite } from "./undo-marks.js";

/**
 * Whether an undo action may run (#1621), asked of the stores right before it does. It undoes every effect its step got, so it
 * runs only when each of them is the step's own and nobody relies on it. One whose every effect another step or another execution
 * has is skipped. Everything else is left to a person: part of it is the step's own, or nobody can say.
 */

export interface VerdictSite extends MarkSite {
  /** The entry the undo is for: its visit has made its effects, or got them again. */
  readonly entry: CompensationEntry;
  readonly effects: StepEffects;
  /** The undo action that would run. */
  readonly compensator: string;
  /** Whether the undo is part of the end of the whole tree: its other executions end with it. */
  readonly isWholeRoot: () => Promise<boolean>;
  /** Whether the entry's own execution ends with the undo: none of its visits stands after it. */
  readonly isEnding: boolean;
  /** Whether the undo it is part of undoes that entry too. */
  readonly covers: (entry: CompensationEntry) => boolean;
  /** The entries of the tree known here: among them the step that asked first. */
  readonly entries: () => readonly CompensationEntry[];
}

/** What becomes of the undo; none of both: it runs. */
export interface UndoVerdict {
  readonly skipped?: SkippedUndo;
  readonly left?: MixedEffects;
}

/** What the marks said, gathered. */
interface Gathered {
  readonly mine: string[];
  readonly others: ForeignEffect[];
  readonly otherSteps: EffectOfOtherStep[];
  readonly reliedOn: EffectReliedOn[];
  readonly expired: string[];
  readonly pending: string[];
  /** An effect whose undo another undo action has begun, or a step nobody knows here: it may not have been undone at all. */
  isOtherUndo: boolean;
}

/** The step that asked first for the effect, as far as it is known here. */
function otherStepOf(site: VerdictSite, name: string, begunBy: string | undefined) {
  const first = site.entries().find((entry) => undoerOf(entry.key) === begunBy);
  const step: EffectOfOtherStep =
    first === undefined
      ? { name }
      : {
          name,
          undo: first.compensator,
          step: first.action,
          visitNumber: first.compensated.visitNumber,
          itemIndex: first.compensated.itemIndex,
        };
  return { step, isSameUndo: first?.compensator === site.compensator };
}

/** Takes an own effect into `to` of whose record nobody can say what it means for the undo. */
function gatherUnsure(to: Gathered, name: string, unsure: string[]): void {
  unsure.push(name);
  to.mine.push(name);
}

/** Takes an effect whose undo has begun already into `to`. */
function gatherBegun(site: VerdictSite, to: Gathered, name: string, begunBy?: string): void {
  const { step, isSameUndo } = otherStepOf(site, name, begunBy);
  to.otherSteps.push(step);
  if (!isSameUndo) to.isOtherUndo = true;
}

/** Takes what one mark said into `to`. */
function gather(site: VerdictSite, to: Gathered, effect: KeyedEffect, answer: Marked): void {
  const { name, isDeclined = false } = effect;
  switch (answer.mark) {
    case UndoMark.Marked:
      if (!isDeclined) to.mine.push(name);
      return;
    case UndoMark.AlreadyBegun:
      gatherBegun(site, to, name, answer.begunBy);
      return;
    case UndoMark.OtherOwner:
      to.others.push(foreignOf({ name, executionId: answer.executionId }));
      return;
    case UndoMark.ReliedOn: {
      const { executions, unlistedReliances: unlisted, visits, unlistedVisits } = answer.reliedBy;
      const executionIds = executions.map((one) => one.executionId);
      to.mine.push(name);
      to.reliedOn.push({ name, executionIds, unlisted, visits, unlistedVisits });
      return;
    }
    case UndoMark.Pending:
      gatherUnsure(to, name, to.pending);
      return;
    case UndoMark.Missing:
      // a refused call whose record went has nothing to undo and nobody who relies on it
      if (!isDeclined) gatherUnsure(to, name, to.expired);
  }
}

const isBlocked = ({ reliedOn, expired, pending, others, isOtherUndo }: Gathered): boolean =>
  isOtherUndo ||
  reliedOn.length + expired.length + pending.length > 0 ||
  others.some(({ executionId }) => executionId === undefined);

/** Whether the undo is known not to run: what is asked from here on is marked as left to a person. */
const isStopped = (gathered: Gathered): boolean =>
  isBlocked(gathered) || gathered.others.length + gathered.otherSteps.length > 0;

type Extent = Pick<UndoMarkRequest, "isWholeRoot" | "isWholeExecution" | "fallenVisits">;

const named = <TOne>(list: readonly TOne[]): readonly TOne[] | undefined =>
  list.length === 0 ? undefined : list;

function verdictOf({ effects: { besides } }: VerdictSite, gathered: Gathered): UndoVerdict {
  if (!isStopped(gathered)) return {};
  const { mine, others, otherSteps, reliedOn, expired, pending } = gathered;
  const own = [...new Set([...mine, ...besides])];
  if (!isBlocked(gathered) && own.length === 0) return { skipped: { otherSteps, others } };
  return {
    left: {
      own,
      others,
      otherSteps: named(otherSteps),
      reliedOn: named(reliedOn),
      expired: named(expired),
      pending: named(pending),
    },
  };
}

/** An effect that may be the step's own or stand with the visit that made it: a person decides, and nobody new is given it. */
async function leftUnsure(site: VerdictSite, to: Gathered, effect: KeyedEffect): Promise<void> {
  to.mine.push(effect.name);
  to.isOtherUndo = true;
  await markedFor(site, effect, { isHeld: true });
}

/** How much of the tree the undo is a part of, as the marks ask for it. */
async function extentOf(site: VerdictSite, entries: readonly CompensationEntry[]): Promise<Extent> {
  const isWholeRoot = await site.isWholeRoot();
  return {
    ...(isWholeRoot ? { isWholeRoot } : {}),
    ...(site.isEnding
      ? { isWholeExecution: true }
      : { fallenVisits: fallenWith(site.entry, entries, site.covers) }),
  };
}

/**
 * Marks the effects of the step and says whether its undo runs. The refused calls come last, and only when nothing else stops
 * the undo: without an undo their key stays usable.
 */
export async function undoVerdictOf(site: VerdictSite): Promise<UndoVerdict> {
  const gathered: Gathered = {
    ...{ mine: [], others: [], otherSteps: [], reliedOn: [], expired: [], pending: [] },
    isOtherUndo: false,
  };
  const { keyed } = site.effects;
  if (keyed.length === 0) return {};
  const entries = site.entries();
  const extent = await extentOf(site, entries);
  for (const effect of keyed) {
    const isHeld = isStopped(gathered);
    if (isHeld && effect.isDeclined === true) break;
    const owner = effect.isDeclined === true ? undefined : ownerOf(effect, site.entry, entries);
    // another visit of the execution made it: that one's undo is the one for it, no mark of this one's
    if (owner !== undefined) {
      gathered.otherSteps.push(owner.step);
      if (owner.isUnsure === true) await leftUnsure(site, gathered, effect);
      continue;
    }
    const how = {
      ...extent,
      ...(isHeld ? { isHeld } : {}),
    };
    const answer = await markedFor(site, effect, how);
    if (answer !== undefined) gather(site, gathered, effect, answer);
  }
  return verdictOf(site, gathered);
}

/** Marks the effects of a step that is left to a person: nobody new is given them, and its own execution makes no other. */
export async function markedAsLeft(
  site: MarkSite & {
    readonly entry: CompensationEntry;
    readonly entries: readonly CompensationEntry[];
  },
  effects: StepEffects,
): Promise<void> {
  for (const effect of effects.keyed) {
    if (effect.isDeclined === true) continue;
    const owner = ownerOf(effect, site.entry, site.entries);
    if (owner === undefined || owner.isUnsure === true)
      await markedFor(site, effect, { isHeld: true });
  }
}
