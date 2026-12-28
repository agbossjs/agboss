import { errorRecordOf } from "../../core/error-record.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import type { FrameLease } from "../../flow/context/frame.js";
import { isAllForeign } from "../../flow/runtime/compensation/foreign-effects.js";
import {
  reasonOfCause,
  unwindingOf,
  UNWINDING_KEY,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { systemClock } from "../../infrastructure/clock.js";
import { UndoScope, UndoState, type TreeUndoMark } from "../../infrastructure/execution-undo.js";
import type { AppDeps } from "../app-deps.js";
import type { TreeState } from "../tree-move-types.js";
import { entriesOfTree, withMarks } from "./begun-parts.js";
import { cutOffRecordOf, marksOf, markTreeUnwinding } from "./tree-unwind-state.js";
import type { TreeUnwindCall, TreeUnwound } from "./tree-undo-sites.js";

export { cutOffRecordOf };

/** What a stop cut off of an undo under way: the entries it covers (`undefined`: every open one). */
export interface CutOff {
  readonly reason: CompensationReason;
  readonly entries?: ReadonlySet<string>;
}

async function begunCutOf(
  deps: AppDeps,
  state: TreeState,
  begunNow: readonly TreeUndoMark[],
  reason: CompensationReason,
): Promise<CutOff | undefined> {
  if (begunNow.some((undo) => undo.scope === UndoScope.Tree)) return { reason };
  const parts = await withMarks(deps, state, begunNow);
  if (parts.length === 0) return undefined;
  return {
    reason: parts[0]?.mark?.reason ?? reason,
    entries: new Set(parts.flatMap(({ mark }) => mark?.entries ?? [])),
  };
}

/**
 * What of an undo the stop of a tree cut off; `undefined` when nothing. The row says it: a stop accepted while the tree was
 * held, and an undo begun. An older build's mark names no undo of the row: its undo counts as begun.
 */
export async function cutOffBy(
  deps: AppDeps,
  state: TreeState,
  lease: TreeUnwindCall<unknown>["lease"],
): Promise<CutOff | undefined> {
  const { trees, tree } = marksOf(deps, state);
  const under = trees && (await unwindingOf(trees, tree, UNWINDING_KEY));
  const reason = under?.reason ?? CompensationReason.ExecutionFailed;
  if (under !== undefined && under.undoId === undefined) return { reason };
  const marks = await lease.undoMarksOf?.(tree);
  if (marks?.isHeldStop !== true) return undefined;
  // Stryker disable next-line ArrayDeclaration: "Stryker was here" has undefined state, so filter drops it
  const begunNow = (marks.undos ?? []).filter((undo) => undo.state === UndoState.Begun);
  return begunCutOf(deps, state, begunNow, reason);
}

/**
 * Marks the tree's undo under way and reports what a stop (`cause`) cuts off of one that had begun (#1763: it was held
 * there), so that the tree's record says what is left undone.
 */
export async function markUnwindingCutOff(
  deps: AppDeps,
  state: TreeState,
  cause: Error,
  lease: TreeUnwindCall<unknown>["lease"],
  isStopCause: boolean,
): Promise<CutOff | undefined> {
  const cut = isStopCause ? await cutOffBy(deps, state, lease) : undefined;
  await markTreeUnwinding(deps, state, cause);
  return cut;
}

/** The result when a held stop already ended unwinding before this pass began. */
export async function heldStoppedResultOf<TCause>(
  deps: AppDeps,
  state: TreeState,
  cause: TCause,
  lease: FrameLease,
): Promise<TreeUnwound<TCause>> {
  const cut = (await cutOffBy(deps, state, lease)) ?? { reason: reasonOfCause(cause) };
  return { error: cause, compensations: await leftUndone(deps, state, cut) };
}

/**
 * What a stop leaves of an undo under way (#1763), newest first: the undos done, and each step still open as a failed one
 * with `execution.hold-undo-blocked`. A finished step no undo covered is not named: it stays, as a stop promises. Entries
 * that cannot be read are told and left out: they never keep a stop from ending the tree.
 */
export async function leftUndone(
  deps: AppDeps,
  state: TreeState,
  cut: CutOff,
): Promise<readonly CompensationRecord[]> {
  try {
    const { entries } = await entriesOfTree(deps, state);
    const at = (deps.clock ?? systemClock).now().toISOString();
    const isCovered = (entry: CompensationEntry): boolean =>
      entry.status !== CompensationEntryStatus.Open || (cut.entries?.has(entry.key) ?? true);
    return entries
      .filter(isCovered)
      .sort((first, second) => second.sequence - first.sequence)
      .flatMap((entry) =>
        entry.status === CompensationEntryStatus.Open && !isAllForeign(entry.foreign)
          ? cutOffRecordOf(entry, cut.reason, at)
          : (entry.undo ?? []),
      );
  } catch (error) {
    deps.log.warn(
      "execution.record-incomplete",
      `execution ${state.runId} is stopped, and what its undo left cannot be named: ${errorRecordOf(error).code}`,
      { executionId: state.runId, tenantId: state.tenantId },
    );
    return [];
  }
}
