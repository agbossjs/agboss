import { CostReport } from "../finops/usage.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../turns/index.js";
import { HoldReason, type FrameworkHold } from "../infrastructure/execution-hold.js";
import { executionVersions } from "../run/versions.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import { compensationRecordsOf } from "../flow/compensation.js";
import { traceUrlFieldOf } from "../tracing/trace-url.js";
import type { AppDeps } from "./app-deps.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { EMPTY_STATE } from "./execution-history.js";
import { holdReasonOf, isUnsealedCall, UNSEALED_CALL_ADVICE } from "./hold-reason.js";
import { isHeldUnread } from "./takeover-limit.js";
import { isOfTakeovers } from "./takeover-streak.js";
import { parkedRecord } from "./parked-output.js";
import { executionEventAt } from "./run-events.js";
import { checkpointOf } from "./cancelled-output.js";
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
 * returns the hold as it stands). `error`, what called for the hold, decides the advice in the log.
 */
export async function raisedHold(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  reason: HoldReason,
  error?: unknown,
): Promise<FrameworkHold> {
  const { deps } = parts;
  const hold = await parts.leases.raiseFrameworkHold(
    treeOf(state),
    { reason, heldByBuildId: deps.build?.buildId ?? executionVersions(deps).configHash },
    holdTransitionOf(state, reason),
  );
  const advice = isUnsealedCall(error) ? UNSEALED_CALL_ADVICE : "fix the cause, then lift the hold";
  const why = isOfTakeovers(hold.reason)
    ? "its process died again and again, and what it did last may have taken effect"
    : "no further step or undo runs, and what ran before stays as it is";
  deps.log.warn(
    "execution.held",
    `execution ${state.runId} is held by the framework (${hold.reason}): ${why} — ${advice}`,
    { executionId: state.runId, tenantId: state.tenantId },
  );
  return hold;
}

/**
 * The paused output of a held tree: built from its last checkpoint when it can be read (a checkpoint that
 * cannot is a warning and an empty one, `checkpointOf`), `isHeld` and the reason on it. `isUnread` (#1878): the tree takes down whoever
 * reads it, so the output is that of an empty checkpoint.
 */
export async function heldOutputOf(
  deps: AppDeps,
  state: TreeState,
  hold: Pick<FrameworkHold, "reason">,
  isUnread = false,
): Promise<PausedExecutionOutput> {
  const values = isUnread ? EMPTY_STATE : await checkpointOf(deps, state);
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

/** The hold raised and told to the observers, the metrics among them. */
export async function raisedAndToldHold(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  reason: HoldReason,
  error: unknown,
): Promise<FrameworkHold> {
  const hold = await raisedHold(parts, state, reason, error);
  await parts.deps.observer.onExecutionPause({
    ...executionEventAt(state, parts.deps),
    pending: [],
    isExternallyPaused: false,
    isHeld: true,
    holdReason: hold.reason,
  });
  return hold;
}

/** The hold raised and told, and the root's record rested `paused` as `Held`, under the tree's `lease`; the held output. */
export async function heldNow(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  lease: Pick<HeldExecutionLease, "token">,
  reason: HoldReason,
  error: unknown,
): Promise<PausedExecutionOutput> {
  const hold = await raisedAndToldHold(parts, state, reason, error);
  const output = await heldOutputOf(parts.deps, state, hold, isHeldUnread(error));
  await parkedRecord(parts, state, output, lease);
  return output;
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
    return await heldNow(parts, state, lease, reason, error);
  } finally {
    await lease.release();
  }
}
