import {
  causeOfMark,
  unwindingOf,
  UNWINDING_KEY,
} from "../flow/runtime/compensation/unwinding-marks.js";
import type { CancelParts, SweptRoot } from "./cancel-requests.js";
import { recordEndedOf } from "./recovery-pass.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { endedWithoutPass } from "./ended-tree.js";
import { endedOrHeld } from "./held-undo.js";
import { readableParts } from "./undo-takeover.js";
import type { ExecutionOutput } from "./types.js";
import { treeOf } from "./tree-ends.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { rootTakeOf } from "./execution-leases.js";
import type { TreeState } from "./tree-move-types.js";
import { withTreeOrigin } from "./tree-origin.js";

/**
 * Taking a tree over whose root's automatic undo was under way (#340 PR 4, AC4): its holder stopped,
 * crashed or lost the lease mid-undo, so its record is still `running` and `@agboss/unwinding` is
 * there (`isUnwinding`, read by `tree-moves.ts` at every take). Whoever takes the tree's lease next
 * — the recovery sweep (before the compatibility check: the undo needs no pass, any config ends it,
 * like #360's request), a resume — finishes the undo on the checkpoint state (pending writes
 * applied), skipping the undos marked done, then ends the tree failed with the recorded reason; no
 * pass runs. Loaded only when a tree has the mark.
 */

/**
 * Finishes the tree's undo under its lease's `signal`; its cancelled output when a cancel began the
 * undo, else its final error (none: no mark).
 */
async function endedUnwinding(
  parts: CancelParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | Error | undefined> {
  const mark = await unwindingOf(parts.trees, treeOf(state), UNWINDING_KEY);
  if (mark === undefined) return undefined;
  const text = `execution ${state.runId} is recovered: its automatic undo goes on, the undos done are skipped`;
  const subject = { executionId: state.runId, tenantId: state.tenantId };
  parts.deps.log.warn("compensation.recovered", text, subject);
  const end = { cause: causeOfMark(mark), signal: lease.signal, lease };
  const ended = await endedWithoutPass(parts, state, end);
  // a cancelled tree resolves its caller cancelled; any other end rejects with its final error
  return ended.output ?? ended.error;
}

/** `endedUnwinding` of a tree the sweep knows by its record only; held instead when its reads took its holders down (#1878). */
async function endedOnceRead(
  parts: CancelParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | Error | undefined> {
  const { deps } = await readableParts(parts, state, lease);
  return endedUnwinding(parts, await withTreeOrigin(deps, state), lease);
}

/** A lease just taken of a tree with the mark: the tree ended, the lease released; its output or final error. */
export async function endedUnwindingAtTake(
  parts: CancelParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | Error | undefined> {
  try {
    return await endedUnwinding(parts, state, lease);
  } finally {
    await lease.release();
  }
}

/**
 * Recovery of a root with the mark, on an instance of any config version: ended when its lease is
 * free; `true` either way (its holder, if any, ends it).
 */
export async function endUnwindingIfFree(
  parts: CancelParts,
  state: TreeState & SweptRoot,
): Promise<boolean> {
  // a root whose record ended since the sweep's listing is not taken over (#520)
  const take = {
    ...rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Unwinding, true),
    isOver: recordEndedOf(parts.deps.turns, state.turnId),
    isReading: true,
  };
  const lease = await parts.leases.tryHold(treeOf(state), take);
  if (lease === undefined) return true;
  try {
    // the sweep's look knows the tree by its record only: its origin is read now that the tree is its own to end (#1614)
    await endedOrHeld(endedOnceRead(parts, state, lease));
  } finally {
    await lease.release();
  }
  return true;
}
