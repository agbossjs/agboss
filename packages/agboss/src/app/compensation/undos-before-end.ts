import {
  CompensationEntryStatus,
  compensationRecordsOf,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import { holderOf } from "../../flow/runtime/compensation/held-entries.js";
import { mergedEntries, type Unwound } from "../../flow/runtime/compensation/unwind.js";
import { failedBefore, treeErrorOf } from "./tree-failures.js";
import type { TreeUnwound } from "./tree-undo-sites.js";

/**
 * The undos that ran before the tree's own, as its end counts them. A failed step's or a failed join's undo
 * may still run when a cancel ends the tree: the tree waits for it and does not undo its entry again, and the
 * visit that ran it is cut off, so how it ended reaches nobody but the tree's end.
 */

/** What is known of the tree's undos once its own is over. */
export interface UndosAtEnd {
  /** The entries as the checkpoint has them, the undone ones closed by their marks. */
  readonly known: readonly CompensationEntry[];
  /** The entries as this instance has them; none where the tree was only just taken over. */
  readonly mirrored: readonly CompensationEntry[];
  /** The entries whose undo ran when the tree ended (`undosSettled`). */
  readonly awaited: ReadonlySet<string>;
}

/**
 * The records of the root's error event: the undos before the end, then the end's, as they ran. Before the
 * end count the ones of entries the root holds — its own, and the ones its finished children moved up to it, as a
 * finished execution lists them — and every one of `failed`.
 */
export function recordsAtEnd(
  rootExecutionId: string,
  entries: readonly CompensationEntry[],
  ended: {
    readonly closed: readonly CompensationEntry[];
    readonly failed: readonly CompensationRecord[];
  },
): readonly CompensationRecord[] {
  const keys = new Set(ended.closed.map((entry) => entry.key));
  const failed = new Set(ended.failed);
  const before = entries.filter(
    (entry) =>
      !keys.has(entry.key) &&
      (holderOf(entry) === rootExecutionId || (entry.undo !== undefined && failed.has(entry.undo))),
  );
  return compensationRecordsOf([...before, ...ended.closed]);
}

/** What the tree ends with, its own undo `done`: its error (`treeErrorOf`) and the records. */
export function endOf<TCause>(
  rootExecutionId: string,
  cause: TCause,
  before: UndosAtEnd,
  done: Pick<Unwound, "closed" | "failures" | "skipped">,
): TreeUnwound<TCause> {
  const entries = mergedEntries(before.known, before.mirrored, done.closed);
  // closed here and open in the checkpoint: the visit ended its undo, and its update never became durable
  const open = before.known.filter((entry) => entry.status === CompensationEntryStatus.Open);
  const cutOff = new Set([...before.awaited, ...open.map((entry) => entry.key)]);
  const compensations = recordsAtEnd(rootExecutionId, entries, {
    closed: done.closed,
    failed: failedBefore(cause, entries, cutOff),
  });
  return {
    error: treeErrorOf(cause, entries, done.failures, cutOff),
    compensations: done.skipped === undefined ? compensations : [...compensations, ...done.skipped],
  };
}
