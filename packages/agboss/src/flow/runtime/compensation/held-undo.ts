import type { UsageRecord } from "../../../finops/usage.js";
import type { CompensationEntry, HeldUndo, HeldVisitSite } from "../../compensation.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationEntryStatus,
  CompensationReason,
} from "./entry-status.js";
import { treeOfFrame } from "./held-entries.js";
import {
  fallsWith,
  isForPerson,
  skippedEntries,
  undoChoiceOf,
  type UndoChoice,
} from "./undo-choice.js";
import { undoOf, UndoKind } from "./undo-names.js";
import { heldForPerson } from "./undo-person.js";
import { unwound } from "./unwind.js";
import { markUndone, withUndoneMarks, type UndoneMarks } from "./unwinding-marks.js";

/**
 * The undo a held-back visit owes (#675): a visit of an undo action that a limit stopped before it
 * ran — the budget exhausted, its deadline passed —, whose `.onError` took the error. The visit
 * stays stopped (a step of the main path is no undo, #656), but the open entry it would
 * have closed is undone at once **as an undo**, the way the execution's automatic undo would have
 * done it without the handler: its own frame and key `<step key>:compensation`, its fence,
 * `compensationTimeout`, no slot and no budget check (the money has to go back) —
 * `CompensationReason.SidePath`, `Compensated`, or `Failed` with the undo's own error. Durable once
 * (#607): marked done in the tree's store (`@agboss/compensated/<compensationKey>`) before the
 * visit's update is written, and read through that mark first — a holder that runs the visit again
 * after a takeover finds it undone and closes the entry by its mark, without undoing again.
 */

/** The entry the visit's undo action undoes when it runs (#1621); `undefined` when it undoes none. */
export function owedEntryOf(
  site: Pick<HeldVisitSite, "entries" | "node" | "scope">,
): CompensationEntry | undefined {
  const choice = undoChoiceOf(site.entries, site.node.id, site.scope);
  return choice?.notOwn === undefined && choice?.about.status === CompensationEntryStatus.Open
    ? choice.about
    : undefined;
}

/**
 * What the visit owes: the entry its action would have undone now, the one its values name (#1621). Nothing when that one is not the
 * execution's to undo, or a failed step's, which nothing undoes on its own: an older one is never undone in its place.
 */
async function owedOf(site: HeldVisitSite): Promise<UndoChoice | HeldUndo> {
  const { frame, parts, entries: all } = site;
  const choice = undoChoiceOf(all, site.node.id, site.scope);
  if (choice === undefined) return {};
  const { about, entries, notOwn } = choice;
  if (notOwn === undefined) return about.status === CompensationEntryStatus.Open ? choice : {};
  if (!isForPerson(choice)) return {};
  const tree = treeOfFrame(frame);
  await heldForPerson(choice, { frame, tree, parts, all });
  const compensations = [...skippedEntries(entries, notOwn)];
  parts?.registry.write(tree, compensations, frame.execution.lease?.scopeKey);
  return { compensations };
}

/** Undoes the entry the held-back visit would have closed: the entry closed and the undo's spend. */
export async function heldUndoOf(site: HeldVisitSite): Promise<HeldUndo> {
  const owed = await owedOf(site);
  if (!("about" in owed)) return owed;
  const { execution } = site.frame;
  const tree = treeOfFrame(site.frame);
  const marks: UndoneMarks = { trees: site.parts?.trees, tree };
  const known = await withUndoneMarks(marks, [owed.about]);
  const timeout = site.parts?.timeout ?? COMPENSATION_TIMEOUT;
  const { deps } = site;
  const undoSite = {
    ...{ graph: deps.graph, container: deps.container, components: deps.components },
    observer: deps.observer,
    execution,
    clock: site.clock,
    timeout,
    stepEntries: deps.stepEntries,
    reason: CompensationReason.SidePath,
    // #1713: an undo's DecisionModel / Embeddings read through the workflow's policies
    pii: deps.pii,
    run: site.run,
  };
  const { closed, usage, finish } = await unwound({
    tree,
    beginning: {
      undo: undoOf(UndoKind.SidePath, owed.about.key),
      lease: execution.lease,
      cause: site.failure,
      reason: undoSite.reason,
      isHeldBack: true,
    },
    covers: fallsWith(owed, site.entries),
    runs: () => false,
    known,
    others: site.entries,
    goesOn: execution.executionId,
    undoSiteOf: () => undoSite,
    parts: site.parts,
    stepEntries: deps.stepEntries,
    clock: site.clock,
    timeout,
    isSealing: false,
    budgets: deps.limits.budgets,
    prices: deps.limits.budgets,
    record: (spent: readonly UsageRecord[]) => deps.limits.budgets.record(spent),
    tally: (spent: readonly UsageRecord[]) => deps.limits.budgets.tally(spent),
    onUndone: (entry) => markUndone(marks, entry),
  });
  await finish();
  // undone by an earlier pass of this visit (#607): its mark closes it, nothing runs again
  const earlier = known.filter((entry) => entry.status === CompensationEntryStatus.Closed);
  return { compensations: [...earlier, ...closed], usage: [...usage] };
}
