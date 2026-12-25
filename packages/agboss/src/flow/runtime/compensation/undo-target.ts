import type { ComponentDeclaration } from "../../decorators/declaration.js";
import type { CompensationEntry, VisitCompensationSite } from "../../compensation.js";
import { keyedEffectsOf } from "../../context/effect-makers.js";
import { ComponentKind } from "../records.js";
import { CompensationEntryStatus } from "./entry-status.js";

/** Which entries a visit of a node has to do with (#340, #1621): asked before the runtime that writes them is loaded. */

/** A node as the checks below read it: its id and its declaration. */
interface DeclaredNode {
  readonly id: string;
  readonly declaration: ComponentDeclaration;
}

/**
 * Whether a visit of the node `id` would undo what the entry says: its step is this workflow's own, the node is its undo action,
 * and it is not undone or settled yet. Besides an open entry it is one that names whose the step's effects are (#1621): the
 * undo action of such a step must not run before that is looked at, also after a join has skipped its undo or an earlier visit of
 * the action was skipped: only an undo that ran settles it.
 */
export const isUndoTarget = (entry: CompensationEntry, id: string): boolean =>
  entry.compensator === id &&
  entry.childPath === undefined &&
  entry.isUndoSettled !== true &&
  (entry.status === CompensationEntryStatus.Open ||
    entry.undo?.skipped !== undefined ||
    entry.undoSkipped !== undefined ||
    (entry.status === CompensationEntryStatus.Committed &&
      (entry.foreign !== undefined || entry.isFailedStep === true)));

/**
 * Whether a visit of `node` opens, commits or closes an entry — an action that declares its undo,
 * the committer or the undo of an entry, a finish with an open entry it commits — so the
 * runtime that does it is loaded (lazily) only then.
 */
export function touchesCompensations(
  node: DeclaredNode,
  entries: readonly CompensationEntry[],
): boolean {
  const { declaration } = node;
  const isAction = declaration.kind === ComponentKind.Action;
  if (isAction && declaration.options.compensateWith !== undefined) return true;
  const open = entries.filter((entry) => entry.status === CompensationEntryStatus.Open);
  // a finish commits its open entries, or moves them up to its parent (#1281b)
  if (declaration.kind === ComponentKind.WorkflowFinish) return open.length > 0;
  // a committer or an undo of the holder's own workflow only: a child's moved entry is not its node's
  const own = open.filter((entry) => entry.childPath === undefined);
  return (
    isAction &&
    (own.some((entry) => entry.committer === node.id) ||
      entries.some((entry) => isUndoTarget(entry, node.id)))
  );
}

/**
 * Whether the visit writes an entry: it touches one, or it got an effect under a business key, which a later visit may be given
 * again (#1621) — also when nothing undoes this one.
 */
export const leavesEntry = ({
  node,
  entries,
  frame,
}: Pick<VisitCompensationSite, "node" | "entries" | "frame">): boolean =>
  touchesCompensations(node, entries) || keyedEffectsOf(frame.step).length > 0;
