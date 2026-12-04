import { CostReport } from "../finops/usage.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../turns/index.js";
import { HoldReason, type FrameworkHold } from "../infrastructure/execution-hold.js";
import { HeldStepError } from "../flow/runtime/hold-errors.js";
import { executionVersions } from "../run/versions.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import { compensationRecordsOf } from "../flow/compensation.js";
import { traceUrlFieldOf } from "../tracing/trace-url.js";
import type { AppDeps } from "./app-deps.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { parkedRecord } from "./parked-output.js";
import { executionEventAt } from "./run-events.js";
import { checkpointOf } from "./cancelled-output.js";
import { CheckpointUnsealError } from "./sealed-checkpointer.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import { ExecutionStatus, type ExecutionOutput, type PausedExecutionOutput } from "./types.js";

/**
 * The framework's hold on an execution (#1458, ADR-0040): the instance that cannot continue a tree safely —
 * a checkpoint value no key opens (`CheckpointUnsealError`, #1401), a required input without a value, a
 * restored value that no longer fits its DTO — freezes the tree in its own slot of the fence row instead of
 * failing or undoing it. No step runs, nothing is undone, the checkpoint is as it was; the call resolves
 * `ExecutionStatus.Paused` with `isHeld` and the reason. Counted (`onExecutionPause`'s `isHeld` → the
 * metrics) and logged with a stable code, the execution's ids and no value.
 */

/** The `CheckpointUnsealError` an error is or is caused by (a graph may wrap what its saver throws). */
export function unsealErrorOf(error: unknown): CheckpointUnsealError | undefined {
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    if (current instanceof CheckpointUnsealError) return current;
  return undefined;
}

/** The hold `cause` calls for: `undefined` when it is no reason to hold. */
export function holdReasonOf(cause: unknown): HoldReason | undefined {
  for (let current: unknown = cause; current instanceof Error; current = current.cause)
    if (current instanceof HeldStepError) return current.reason;
  return unsealErrorOf(cause) === undefined ? undefined : HoldReason.CheckpointUnreadable;
}

/** The history row of a hold: the thread is `Held`. */
const holdTransitionOf = (state: TreeState, reason: HoldReason): NewStatusTransition => ({
  tenantId: state.tenantId,
  threadId: state.threadId,
  toStatus: ThreadStatus.Held,
  trigger: StatusTrigger.Hold,
  reason,
});

/**
 * Raises the hold on `state`'s tree — durable, fencing the root lease's token, its history row in the
 * same step — and logs it once, when this call raised it (the hold's `heldAt` is the store's: a repeat
 * returns the hold as it stands).
 */
export async function raisedHold(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  reason: HoldReason,
): Promise<FrameworkHold> {
  const { deps } = parts;
  const hold = await parts.leases.raiseFrameworkHold(
    treeOf(state),
    { reason, heldByBuildId: deps.build?.buildId ?? executionVersions(deps).configHash },
    holdTransitionOf(state, reason),
  );
  deps.log.warn(
    "execution.held",
    `execution ${state.runId} is held by the framework (${hold.reason}): no step ran and nothing was undone — fix the cause, then lift the hold`,
    { executionId: state.runId, tenantId: state.tenantId },
  );
  return hold;
}

/**
 * The paused output of a held tree: built from its last checkpoint when it can be read (a checkpoint that
 * cannot is a warning and an empty one, `checkpointOf`), `isHeld` and the reason on it.
 */
export async function heldOutputOf(
  deps: AppDeps,
  state: TreeState,
  hold: Pick<FrameworkHold, "reason">,
): Promise<PausedExecutionOutput> {
  const values = await checkpointOf(deps, state);
  return {
    status: ExecutionStatus.Paused,
    isExternallyPaused: false,
    isHeld: true,
    holdReason: hold.reason,
    threadId: state.threadId,
    tenantId: state.tenantId,
    executionId: state.runId,
    path: values.path,
    spend: CostReport.fromUsage(values.usage),
    launches: values.launches,
    children: withChildPauses(values.children, []),
    handledErrors: values.handledErrors,
    compensations: compensationRecordsOf(values.compensations),
    toolCalls: values.toolCalls,
    retrievals: values.retrievals,
    pending: [],
    ...traceUrlFieldOf(deps.tracing, {
      workflow: deps.config.name,
      threadId: state.threadId,
      tenantId: state.tenantId,
      runId: state.runId,
    }),
  };
}

/**
 * A tree whose plan could not be read (#1458): the lease is held and no pass has begun — an answer or a
 * recovery found a checkpoint no key opens. The hold is raised and told, the root's record goes back to
 * `paused` as `Held`, the lease is released and the held output is the call's. `undefined` when `error` is
 * no reason to hold: the caller's own handling goes on.
 */
export async function heldAtPlan(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  lease: HeldExecutionLease,
  error: unknown,
): Promise<ExecutionOutput | undefined> {
  const reason = holdReasonOf(error);
  if (reason === undefined) return undefined;
  try {
    const hold = await raisedHold(parts, state, reason);
    const output = await heldOutputOf(parts.deps, state, hold);
    await parts.deps.observer.onExecutionPause({
      ...executionEventAt(state, parts.deps),
      pending: [],
      isExternallyPaused: false,
      isHeld: true,
      holdReason: hold.reason,
    });
    await parkedRecord(parts, state, output, lease);
    return output;
  } finally {
    await lease.release();
  }
}
