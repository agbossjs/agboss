import { ExecutionError } from "../../core/error-families/run-errors.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import { isRecordedAs } from "../../flow/runtime/child-exit.js";

/**
 * Every failed undo a tree's end has to tell, whoever ran it. A child undoes its own steps before its tree does, and says so with
 * the error its parent's step gets; a cancel ends that step's run first, so nobody reads the error and the tree ended as
 * `cancelled` with a refund missing. The child's entry keeps the undo's record, closed as failed: it is counted here. An undo
 * on a side path is the flow's own step: when it fails, the flow handles that or fails with it, and the record alone keeps
 * it here. No side path takes any other failed undo (`errorHandlerOf`), so one the tree ends without was lost on the way.
 */

/** What an entry says of its undo. */
type UndoneEntry = Pick<CompensationEntry, "status" | "undo">;

/** The undos the closed `entries` hold that failed, but for the flow's own (`CompensationReason.SidePath`). */
function failedIn(entries: readonly UndoneEntry[]): readonly CompensationRecord[] {
  return entries.flatMap(({ status, undo }) =>
    status === CompensationEntryStatus.Closed &&
    undo?.status === CompensationStatus.Failed &&
    undo.reason !== CompensationReason.SidePath
      ? [undo]
      : [],
  );
}

/**
 * What the tree ends with: `cause`, or `ExecutionError.CompensationFailed` naming each failed undo — but for those `cause`
 * names itself: a child's or a join's failed undo that did reach the root is not told twice.
 */
export function treeErrorOf<TCause>(
  cause: TCause,
  entries: readonly UndoneEntry[],
  own: readonly CompensationRecord[],
): TCause | ExecutionError.CompensationFailed {
  // rebuilt from its record by another instance, the cause names its failures in its text only: this unwind's own are new
  const isRebuilt = isRecordedAs(cause, ExecutionError.CompensationFailed.code);
  const told = cause instanceof ExecutionError.CompensationFailed ? cause.failures : [];
  const known = new Set(told.map((failure) => failure.compensated.idempotencyKey));
  const ended = isRebuilt ? [] : failedIn(entries);
  const failures = [...ended, ...own].filter(({ compensated }) => {
    const isNew = !known.has(compensated.idempotencyKey);
    known.add(compensated.idempotencyKey);
    return isNew;
  });
  return failures.length === 0
    ? cause
    : new ExecutionError.CompensationFailed({ failures: [...told, ...failures], cause });
}
