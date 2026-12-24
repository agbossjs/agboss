import { currentOutputOf, isEndedWithoutFinish } from "./current-output.js";
import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import { StatusTrigger, ThreadStatus } from "../turns/index.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { orReleased } from "./lease-guard.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";

/**
 * The tree is paused from outside (#1341c, `app.pause`) while a business pause (`@ExternalTask`,
 * `@ToolApproval`) is open: `dual_paused`. Nothing but `app.unpause` moves it — an answer is refused,
 * an expiry is deferred, the sweep's wake of an answered pause waits — so an operator's freeze is
 * never undone by a timer or an answer. The mark is the lease row's, read from the database whatever
 * the coordination store says (D6).
 */

/**
 * Whether the tree is frozen: its fence row carries an operator's pause or the framework's hold (#1458, its
 * own slot) — nothing moves it, an answer, an expiry, a reminder or a reassignment included; a store that
 * fails rejects.
 */
export async function isExternallyPaused(
  leases: Pick<ExecutionLeases, "pauseOf">,
  tree: ExecutionTree,
): Promise<boolean> {
  const marks = await leases.pauseOf(tree);
  return marks.pause !== undefined || marks.hold !== undefined;
}

/**
 * A change to a pause of a tree the framework holds (#1458) is refused: `app.setPauseTimeout` and
 * `app.reassignPause` move nothing while the tree is held — the lift moves every deadline by the time held, and a
 * change made meanwhile would be shifted too (`ExecutionError.Held`).
 */
export async function assertNotHeld(
  leases: Pick<ExecutionLeases, "pauseOf"> | undefined,
  tree: ExecutionTree,
): Promise<void> {
  if (leases === undefined || (await leases.pauseOf(tree)).hold === undefined) return;
  throw new ExecutionError.Held({
    message:
      "the execution is held by the framework: its pauses change after an operator lifts the hold (app.liftHold)",
  });
}

/**
 * `app.resume` of an answer on a tree frozen from outside is refused before it is recorded
 * (`ExecutionError.ExternallyPaused`): stage 1 of the resume, so the pause stays open and the answer
 * can be given again once the operator unpauses.
 */
export async function assertNotExternallyPaused(
  leases: Pick<ExecutionLeases, "pauseOf"> | undefined,
  tree: ExecutionTree,
): Promise<void> {
  if (leases === undefined) return;
  const marks = await leases.pauseOf(tree);
  // the framework's hold (#1458): lifted by `app.liftHold`, never by `app.unpause`
  if (marks.hold !== undefined)
    throw new ExecutionError.Held({
      message:
        "the execution is held by the framework: an operator lifts the hold (app.liftHold), then answer its pause again",
    });
  if (marks.pause === undefined) return;
  throw new ExecutionError.ExternallyPaused({
    message:
      "the execution is paused from outside (app.pause): app.unpause(threadId) first, then answer its pause again",
  });
}

/**
 * A lease just taken for a tree frozen from outside (#1341c): nothing moves it. The answer that
 * brought the take — a channel's decision, an A2A or MCP answer — stays recorded (the pause
 * `Resolved`, never lost); the record its mark made `running` goes back to `paused`, so that no
 * recovery continues it and the sweep's wake (`answered-wake`) takes the answer once `app.unpause`
 * lifts the freeze — it resumes exactly once. The lease is released; `true` when the tree is frozen.
 *
 * A tree that ended without a finish is not frozen, though its fence row still carries the mark (#1609:
 * paused from outside, then cancelled or stopped, before a late resume had the lease): `false`, the lease
 * held, and the take goes on to the refusal of an ended tree (`refusedIfFailed`).
 */
export async function heldWhileFrozen(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<boolean> {
  const marks = await orReleased(lease, () => parts.leases.pauseOf(treeOf(state)));
  if (marks.pause === undefined && marks.hold === undefined) return false;
  const record = await orReleased(lease, () =>
    parts.deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId),
  );
  if (isEndedWithoutFinish(record, state)) return false;
  try {
    // the framework's hold (#1458): the thread's status stays `Held`, not the `Paused` a business rest makes
    const context =
      marks.hold === undefined
        ? undefined
        : { toStatus: ThreadStatus.Held, trigger: StatusTrigger.Hold };
    if (record !== undefined) {
      const paused = { ...record, status: ExecutionRecordStatus.Paused };
      if (context === undefined)
        await parts.deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Running, paused);
      else
        await parts.deps.turns.completeIfStatus(
          record.id,
          ExecutionRecordStatus.Running,
          paused,
          context,
        );
    }
  } finally {
    await lease.release();
  }
  return true;
}

/** `heldWhileFrozen` for a resume: the output the tree rests with (still paused), or `undefined` when it is not frozen. */
export async function frozenOutputOf(
  parts: Pick<TreeMoveParts, "deps" | "leases" | "paused">,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | undefined> {
  if (!(await heldWhileFrozen(parts, state, lease))) return undefined;
  const output = await currentOutputOf(parts.deps, parts.paused, state);
  const { hold } = await parts.leases.pauseOf(treeOf(state));
  return hold !== undefined && output.status === ExecutionStatus.Paused
    ? { ...output, isHeld: true, holdReason: hold.reason }
    : output;
}
