import { ResumeReason } from "../core/observability.js";
import { continueAgent } from "../run/continue-agent.js";
import { runningOutcome } from "../run/execute.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../turns/index.js";
import { leftOutputOf } from "./left-tree.js";
import { runOptionsOf } from "./live-runs.js";
import { treeOf } from "./tree-ends.js";
import type { PlannedPass, TreeCall, TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";
import type { rootRecordOf } from "./ended-tree.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import type { UnpauseCommand, UnpauseHooks } from "./unpause-move.js";

/** The history row of the lift (#1341d): the thread is `Running` again, or `Paused` at its business pause. */
export const liftOf = (
  state: TreeState,
  toStatus: ThreadStatus,
  command: UnpauseCommand,
): NewStatusTransition => ({
  tenantId: state.tenantId,
  threadId: state.threadId,
  toStatus,
  trigger: StatusTrigger.Unpause,
  ...(command.ownerId === undefined ? {} : { actor: command.ownerId }),
  ...(command.reason === undefined ? {} : { reason: command.reason }),
});

/** A tree whose freeze is lifted and that an instance of its own goes on with. */
export async function leftUnpaused(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput> {
  await lease.release();
  return leftOutputOf(parts, state);
}

/** Marks a paused record running and clears its unpause mark in the safe order (#1341c). */
async function markRunningForUnpause(
  parts: TreeMoveParts,
  state: TreeState,
  record: NonNullable<Awaited<ReturnType<typeof rootRecordOf>>>,
  command: UnpauseCommand,
): Promise<void> {
  if (record.status === "paused") {
    const outcome = runningOutcome(record.route, record.costUsd);
    const context = liftOf(state, ThreadStatus.Running, command);
    await parts.deps.turns.completeIfStatus(
      record.id,
      ExecutionRecordStatus.Paused,
      outcome,
      context,
    );
  }
  await parts.leases.unpause(treeOf(state), liftOf(state, ThreadStatus.Running, command));
}

/** Continues an unpaused tree after admission and pause-state checks pass (#1341c). */
export async function continueUnpaused(
  parts: TreeMoveParts,
  hooks: UnpauseHooks,
  at: {
    readonly state: TreeState;
    readonly call: TreeCall;
    readonly command: UnpauseCommand;
    readonly lease: Awaited<ReturnType<TreeMoveParts["leases"]["hold"]>>;
    readonly record: NonNullable<Awaited<ReturnType<typeof rootRecordOf>>>;
    readonly isHere: boolean;
  },
): Promise<ExecutionOutput> {
  const { state, call, command, lease, record, isHere } = at;
  await markRunningForUnpause(parts, state, record, command);
  if (!isHere) return await leftUnpaused(parts, state, lease);
  await hooks.announce(ResumeReason.Unpaused, undefined, state, command.reason);
  const interrupted = { ...state, turnId: record.id };
  const pass: PlannedPass = {
    pass: (moving, signal) => continueAgent(interrupted, moving, runOptionsOf(call, signal)),
  };
  return await hooks.drained(state, lease, pass);
}
