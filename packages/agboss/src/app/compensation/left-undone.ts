import { ExecutionError } from "../../core/error-families/run-errors.js";
import { errorRecordOf } from "../../core/error-record.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import { isAllForeign } from "../../flow/runtime/compensation/foreign-effects.js";
import { mergedEntries } from "../../flow/runtime/compensation/unwind.js";
import {
  unwindingOf,
  UNWINDING_KEY,
  withUndoneMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { AppDeps } from "../app-deps.js";
import type { TreeState } from "../tree-move-types.js";
import { checkpointOf, marksOf } from "./root-unwind.js";

/** The record of an undo a stop cut off: its step may still hold its side effect, as after an undo that threw. */
export const cutOffRecordOf = (
  entry: CompensationEntry,
  reason: CompensationReason,
  at: string,
  why = "the execution was stopped while its undo was held",
): CompensationRecord => ({
  compensated: entry.compensated,
  compensator: {
    name: entry.compensator,
    kind: ComponentKind.Action,
    promptHash: undefined,
    schemaHash: undefined,
  },
  reason,
  status: CompensationStatus.Failed,
  error: errorRecordOf(
    new ExecutionError.HoldUndoBlocked({
      message: `${entry.action} is not undone: ${why}`,
    }),
  ),
  startedAt: at,
  endedAt: at,
});

/**
 * What a stop leaves of an undo under way (#1763), newest first: the undos done, and each step still open as a failed one
 * with `execution.hold-undo-blocked`. Entries that cannot be read are told and left out: they never keep a stop from ending
 * the tree.
 */
export async function leftUndone(
  deps: AppDeps,
  state: TreeState,
  why?: string,
): Promise<readonly CompensationRecord[]> {
  try {
    const marks = marksOf(deps, state);
    const { entries } = await checkpointOf(deps, state);
    const known = await withUndoneMarks(marks, entries);
    const mark = marks.trees && (await unwindingOf(marks.trees, marks.tree, UNWINDING_KEY));
    const reason = mark?.reason ?? CompensationReason.ExecutionFailed;
    const at = (deps.clock ?? systemClock).now().toISOString();
    const mirrored = deps.compensation?.registry.entriesOf(marks.tree, () => true) ?? [];
    return [...mergedEntries(known, mirrored)]
      .sort((first, second) => second.sequence - first.sequence)
      .flatMap((entry) =>
        entry.status === CompensationEntryStatus.Open && !isAllForeign(entry.foreign)
          ? cutOffRecordOf(entry, reason, at, why)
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
