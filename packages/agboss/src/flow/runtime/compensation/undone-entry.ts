import type { UsageRecord } from "../../../finops/usage.js";
import type { CompensationEntry } from "../../compensation.js";
import type { UndoBeginning } from "./begun-undo.js";
import { mixedText } from "./foreign-effects.js";
import { assertNoneMixed, type MixedEntry } from "./mixed-steps.js";
import { undone, type CutUndoSpend, type Undone, type UndoSite } from "./undo.js";
import { keptAsLeft, leftEntryOf } from "./undo-left.js";
import type { UnwindSite } from "./unwind-settle.js";

/** One entry of an unwind (`unwind.ts`, its only caller, which began the undo on the tree's fence row before). */

/** Where the undo of `entry` runs, its effects named as those of `beginning`. */
const undoSiteIn = (
  site: UnwindSite,
  entry: CompensationEntry,
  { undo }: UndoBeginning,
): UndoSite => ({
  ...site.undoSiteOf(entry),
  undoId: undo.undoId,
  prices: site.prices,
  tally: site.tally,
});

/** The entry undone; or left to a person: what its undo would reach is not the step's own, or nobody can say (#1621). */
export async function undoneOrLeft(
  site: UnwindSite,
  entry: CompensationEntry,
  beginning: UndoBeginning,
  cut: CutUndoSpend = () => undefined,
): Promise<Undone | MixedEntry> {
  const known = await leftEntryOf(site, entry);
  const ran = await undone(
    entry,
    undoSiteIn(site, entry, beginning),
    {
      stores: site.parts?.effects,
      isLeft: known !== undefined,
      isWholeRoot: site.isWholeRoot ?? (() => Promise.resolve(false)),
      isEnding: entry.executionId !== site.goesOn,
      covers: site.covers,
      entries: () => [
        ...site.known,
        ...(site.others ?? []),
        ...(site.parts?.registry.entriesOf(site.tree, () => true) ?? []),
      ],
    },
    cut,
  );
  if ("record" in ran) {
    toldOfSkip(site, ran);
    return ran;
  }
  return known ?? (await keptAsLeft(site, entry, ran.left ?? { own: [entry.action], others: [] }));
}

/** A line of the log for an undo that was skipped: whose the effects are. */
function toldOfSkip(site: UnwindSite, { entry, record: { skipped } }: Undone): void {
  if (skipped === undefined) return;
  const text = `the undo of ${entry.action} by ${entry.compensator} did not run (${mixedText({ own: [], ...skipped })})`;
  const subject = { executionId: entry.executionId, tenantId: site.tree.tenantId };
  site.parts?.log?.warn("compensation.undo-skipped", text, subject);
}

/** Holds the tree for the entries left to a person (#1621); what the other undos cost is written first, for the hold ends the pass. */
export async function leftToPerson(
  site: UnwindSite,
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
