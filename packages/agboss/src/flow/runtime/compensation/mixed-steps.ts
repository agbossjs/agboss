import { isHandedOver } from "../../../app/handed-over-error.js";
import { quotedErrorRecordOf } from "../../../pii/known-records.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { CompensationEntry } from "../../compensation.js";
import { EffectOutcomeUnknownError } from "../hold-errors.js";
import { isMixed, type MixedEffects } from "./foreign-effects.js";
import {
  keepUnknownEffects,
  unacknowledgedEffects,
  type UnknownEffect,
} from "./unknown-effects.js";
import type { UnwindSite } from "./unwind.js";
import type { Undone } from "./undo.js";

/**
 * The steps an unwind may not undo (#1621): their undo action would undo another execution's work with their own. Everything
 * else is undone first; then the tree is held, and the step and its own effects are named, until a person has looked and
 * lifted the hold. The same hold as for an effect of unknown outcome (#1850): one tree has one list of what is left to a person.
 */

/** An entry its undo action may not undo. */
export type MixedEntry = CompensationEntry & { readonly foreign: MixedEffects };

/** How the undo of an entry ended: it ran, or it is left to a person (#1621). */
export type UndoEnd = Undone | MixedEntry;

/** Undoes an entry an unwind's seal caught: it opened after the unwind ended. */
export type LateUndo = (entry: CompensationEntry) => void;

/** An ended unwind: which entries it covers and what undoes a late one. */
export interface Seal {
  readonly covers: (entry: CompensationEntry) => boolean;
  readonly undo: LateUndo;
  /** Whether the unwind was the whole tree's: nothing is left for any other one. */
  readonly isWholeTree: boolean;
}

export const isMixedEntry = (entry: CompensationEntry): entry is MixedEntry =>
  entry.foreign !== undefined && isMixed(entry.foreign);

/** The entry as the list of a held tree names it. */
export const mixedEffectOf = (entry: MixedEntry): UnknownEffect => ({
  name: entry.action,
  executionId: entry.executionId,
  mixed: entry.foreign,
});

/** Persists mixed entries as a person's without throwing a hold (e.g. when a stop or earlier throw ends the loop). */
export async function keepMixed(
  site: Pick<UnwindSite, "tree" | "parts">,
  entries: readonly MixedEntry[],
): Promise<void> {
  const trees = site.parts?.trees;
  if (entries.length === 0 || trees === undefined) return;
  const at = { trees, tree: site.tree };
  for (const executionId of new Set(entries.map((entry) => entry.executionId))) {
    const own = entries.filter((entry) => entry.executionId === executionId);
    await keepUnknownEffects(at, executionId, own.map(mixedEffectOf));
  }
}

/** Holds the tree for the entries the unwind left, unless a person has acknowledged them. */
export async function assertNoneMixed(
  site: Pick<UnwindSite, "tree" | "parts">,
  entries: readonly MixedEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  const { tree, parts } = site;
  const trees = parts?.trees;
  // no store to keep the names in, so no hold to lift either (a unit runner): the unwind fails with them
  if (trees === undefined) throw new EffectOutcomeUnknownError(entries.map(mixedEffectOf));
  await keepMixed(site, entries);
  const open = await unacknowledgedEffects(
    { trees, tree },
    async () => (await parts?.isHeld?.(tree)) === true,
  );
  if (open.length > 0) throw new EffectOutcomeUnknownError(open);
}

/** The undos were cut by a hold or a hand-over: nobody gets what they spent but the ledger, and its failure hides no hold. */
async function spentWhenCut(
  site: Pick<UnwindSite, "tree" | "parts" | "record">,
  usage: readonly UsageRecord[],
): Promise<void> {
  try {
    await site.record(usage);
  } catch (error) {
    if (isHandedOver(error)) throw error;
    const { rootExecutionId: executionId, tenantId } = site.tree;
    const text = `what the undos of execution ${executionId} spent before they were cut is not in the ledger: ${quotedErrorRecordOf(error).message}`;
    site.parts?.log?.warn("compensation.spend-unrecorded", text, { executionId, tenantId });
  }
}

/** Keeps any mixed entries and records spend before rethrowing an error that aborted the unwind loop. */
export async function keepMixedOnThrow(
  site: Pick<UnwindSite, "tree" | "parts" | "record">,
  mixed: readonly MixedEntry[],
  usage: readonly UsageRecord[],
  error: unknown,
): Promise<never> {
  // a name that could not be kept goes first: the pass must not end as if nobody had to look at them
  await keepMixed(site, mixed);
  await spentWhenCut(site, usage);
  throw error;
}

/** Holds the tree for entries left to a person; records what other undos cost first, since the hold ends the pass. */
export async function mixedLeftToPerson(
  site: Pick<UnwindSite, "tree" | "parts" | "record">,
  mixed: readonly MixedEntry[],
  usage: readonly UsageRecord[],
): Promise<void> {
  try {
    await assertNoneMixed(site, mixed);
  } catch (error) {
    await site.record(usage);
    throw error;
  }
}
