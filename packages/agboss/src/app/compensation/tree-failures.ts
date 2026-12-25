import { errorCausesOf } from "../../core/error-causes.js";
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
 * it here — unless the tree's end cut the flow off before it could. No side path takes any other failed undo (`errorHandlerOf`), so one the tree ends without was lost on the way.
 */

/** What an entry says of its undo. */
type UndoneEntry = Pick<CompensationEntry, "status" | "undo">;

/** What the chain of `cause` tells of failed undos: the ones it names, and whether one names them in its text only. */
function toldBy(cause: unknown) {
  const failures: CompensationRecord[] = [];
  // rebuilt from its record by another instance, it names its failures in its text only
  let isRebuilt = false;
  for (const error of errorCausesOf(cause)) {
    if (error instanceof ExecutionError.CompensationFailed) failures.push(...error.failures);
    else if (error instanceof Error && isRecordedAs(error, ExecutionError.CompensationFailed.code))
      isRebuilt = true;
  }
  return { failures, isRebuilt };
}

const keyOf = ({ compensated }: CompensationRecord): string => compensated.idempotencyKey;

const NONE: ReadonlySet<string> = new Set();

/**
 * The undos the closed `entries` hold that failed and that `cause` does not tell: but for the flow's own
 * (`CompensationReason.SidePath`), which count only for a step in `cutOff`, whose visit the tree's end cut off.
 */
export function failedBefore(
  cause: unknown,
  entries: readonly UndoneEntry[],
  cutOff: ReadonlySet<string> = NONE,
): readonly CompensationRecord[] {
  const { failures, isRebuilt } = toldBy(cause);
  // this unwind's own failures are new even then: they are the caller's to add
  if (isRebuilt) return [];
  const told = new Set(failures.map(keyOf));
  return entries.flatMap(({ status, undo }) => {
    if (status !== CompensationEntryStatus.Closed || undo?.status !== CompensationStatus.Failed)
      return [];
    const isHandled = undo.reason === CompensationReason.SidePath && !cutOff.has(keyOf(undo));
    return isHandled || told.has(keyOf(undo)) ? [] : [undo];
  });
}

/**
 * What the tree ends with: `cause`, or `ExecutionError.CompensationFailed` naming each failed undo, the ones before the end
 * first — but for those `cause` names itself: a child's or a join's failed undo that did reach the root is not told twice.
 */
export function treeErrorOf<TCause>(
  cause: TCause,
  entries: readonly UndoneEntry[],
  own: readonly CompensationRecord[],
  cutOff: ReadonlySet<string> = NONE,
): TCause | ExecutionError.CompensationFailed {
  const { failures: told } = toldBy(cause);
  const known = new Set(told.map(keyOf));
  const failures = [...failedBefore(cause, entries, cutOff), ...own].filter((undo) => {
    const isNew = !known.has(keyOf(undo));
    known.add(keyOf(undo));
    return isNew;
  });
  return failures.length === 0
    ? cause
    : new ExecutionError.CompensationFailed({ failures: [...told, ...failures], cause });
}
