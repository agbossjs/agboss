import type { CompensationEntry } from "../../compensation.js";
import type { ScopeRecords } from "../records.js";
import { isMixed, type MixedEffects } from "./foreign-effects.js";
import { onlyReplayed } from "./undo-owner.js";
import { CompensationEntryStatus } from "./entry-status.js";
import { isUndoTarget } from "./undo-target.js";

/**
 * What a visit of an undo action is about (#1621), whether it runs, is skipped or was held back by a limit: the charge its own
 * values name, never just the newest one. One lookup for all three, so that they cannot take different entries.
 */

export interface UndoChoice {
  /** The one entry the action undoes when it runs. */
  readonly about: CompensationEntry;
  /** Every entry the values of the visit name: `about` and the ones beside it. */
  readonly entries: readonly CompensationEntry[];
  /** Whose the effects are when some are not this execution's, or when none of them is left to undo: the action does not run as it is. */
  readonly notOwn?: MixedEffects;
  /** Nothing is left to undo: it was decided before, or other visits made every effect. Nobody has to look. */
  readonly isDecided?: true;
}

/** Whether the entry's step read the very values the undo action would read now. */
const isOfScope = ({ input }: CompensationEntry, scope: ScopeRecords): boolean =>
  Object.values(input).every((record) => scope[record.slot]?.valueId === record.valueId);

/** What other executions made of the entry's effects. */
const othersOf = ({ foreign, undoSkipped }: CompensationEntry) =>
  foreign?.others ?? undoSkipped?.others ?? [];

/** Whether an undo of it was decided already, or reaches nothing: it adds no own effect to the ones asked about. */
const isSettled = (entry: CompensationEntry, all: readonly CompensationEntry[]): boolean =>
  entry.undoSkipped !== undefined || onlyReplayed(entry, all) !== undefined;

/** Whose the effects of the entries are, taken together: an entry that names none is a step of its own effects. */
function togetherOf(
  entries: readonly CompensationEntry[],
  all: readonly CompensationEntry[],
): MixedEffects {
  const own = entries.flatMap((entry) => {
    if (isSettled(entry, all)) return [];
    const { foreign } = entry;
    return foreign !== undefined && foreign.others.length > 0 ? foreign.own : [entry.action];
  });
  return { own, others: entries.flatMap(othersOf) };
}

/** Why nothing is left to undo: every one of them was skipped before, or is another visit's. */
const settledReason = (
  newest: CompensationEntry,
  all: readonly CompensationEntry[],
): MixedEffects =>
  newest.undoSkipped ?? {
    own: [],
    others: [],
    // Stryker disable next-line ArrayDeclaration: equivalent: newest is settled without undoSkipped so onlyReplayed is defined
    otherSteps: onlyReplayed(newest, all) ?? [],
  };

/**
 * The entries a visit of the undo action `id` names now: it reads the scope, so they are the ones whose step had the same values
 * there, and in a loop over orders an earlier order's entry is not one of them. When none has the same values, a step between
 * wrote them anew, it cannot be told which of them it is: all of them. `undefined`: it undoes nothing this execution did.
 */
export function undoChoiceOf(
  all: readonly CompensationEntry[],
  id: string,
  scope: ScopeRecords,
): UndoChoice | undefined {
  const targets = all
    .filter((entry) => isUndoTarget(entry, id))
    .toSorted((first, second) => first.sequence - second.sequence);
  const matching = targets.filter((entry) => isOfScope(entry, scope));
  const entries = matching.length > 0 ? matching : targets;
  const newest = entries.at(-1);
  if (newest === undefined) return undefined;
  const owing = entries.filter((entry) => !isSettled(entry, all)).at(-1);
  if (owing === undefined)
    return { about: newest, entries, notOwn: settledReason(newest, all), isDecided: true };
  const together = togetherOf(entries, all);
  return together.others.length > 0
    ? { about: owing, entries, notOwn: together }
    : { about: owing, entries };
}

/**
 * The entries that fall with the one the visit undoes: it, and the ones its values name too that were only given effects again.
 * Their undo is this very visit, so they are no reason to hold it; one with an effect of its own still stands.
 */
export const fallsWith =
  ({ about, entries }: UndoChoice, all: readonly CompensationEntry[]) =>
  (one: CompensationEntry): boolean =>
    one.key === about.key ||
    (entries.some(({ key }) => key === one.key) && onlyReplayed(one, all) !== undefined);

/** Whether a person has to look before the visit goes on: something of it is, or may be, the execution's own. */
export const isForPerson = ({ notOwn, isDecided }: UndoChoice): boolean =>
  notOwn !== undefined && isDecided !== true && isMixed(notOwn);

/** The entries once their undo action was skipped: no later visit of it runs for them, nor does the automatic undo. */
export const skippedEntries = (
  entries: readonly CompensationEntry[],
  effects: MixedEffects,
): readonly CompensationEntry[] =>
  entries.map((entry) => ({
    ...entry,
    status:
      entry.status === CompensationEntryStatus.Open
        ? CompensationEntryStatus.Committed
        : entry.status,
    undoSkipped: entry.undoSkipped ?? effects,
  }));
