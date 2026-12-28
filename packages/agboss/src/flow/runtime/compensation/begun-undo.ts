import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import {
  BeginUndoAnswer,
  UndoScope,
  type UndoRequest,
} from "../../../infrastructure/execution-undo.js";
import type { CompensationEntry } from "../../compensation.js";
import type { FrameLease } from "../../context/frame-lease.js";
import type { CompensationParts } from "./registry.js";
import { UndoStoppedError } from "./stopped-tree.js";
import { markPart, type PartFacts } from "./undo-names.js";

/**
 * An automatic undo begins on its tree's fence row (`ExecutionLeaseRepository.beginUndo`), in one order with `app.stop`: a
 * stop accepted first means nothing is undone, an undo begun first is ended by whoever holds the tree. What it covers and why
 * is in the tree's store before, so an undo found begun can always be ended.
 */

/** An undo as it is begun: its name on the row, the lease it runs under (none in a unit runner), what its mark says. */
export interface UndoBeginning extends PartFacts {
  readonly undo: UndoRequest;
  readonly lease: FrameLease | undefined;
}

/** Runs `ask` under the lease held, taken back first when it is yielded: the row compares its token. */
async function underLease<T>(lease: FrameLease, ask: () => Promise<T>): Promise<T> {
  const leave = await lease.enterStep({ isUndo: true });
  try {
    return await ask();
  } finally {
    leave();
  }
}

/** Begins the undo of `entries`; rejects with `UndoStoppedError` when a stop was accepted first. */
export async function begun(
  { undo, lease, ...facts }: UndoBeginning,
  tree: ExecutionTree,
  entries: readonly CompensationEntry[],
  parts: CompensationParts | undefined,
): Promise<void> {
  if (lease?.beginUndo === undefined) return;
  const { leaseExecutionId } = lease;
  // the whole tree's mark is `@agboss/unwinding`, written by its end
  if (undo.scope === UndoScope.Part)
    await markPart(parts?.trees, tree, undo.undoId, { ...facts, entries, leaseExecutionId });
  // Stryker disable next-line OptionalChaining: beginUndo was verified defined above and is a readonly lease method
  const answer = await underLease(lease, async () => lease.beginUndo?.(tree, undo));
  if (answer === BeginUndoAnswer.Stopped) throw new UndoStoppedError();
}

/** The undo is over: all it covers is undone, and kept as undone. */
export async function finished({ undo, lease }: UndoBeginning, tree: ExecutionTree): Promise<void> {
  if (lease?.finishUndo === undefined) return;
  // Stryker disable next-line OptionalChaining: finishUndo was verified defined above and is a readonly lease method
  await underLease(lease, async () => lease.finishUndo?.(tree, undo.undoId));
}
