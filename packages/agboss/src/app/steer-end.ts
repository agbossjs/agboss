import { ExecutionError } from "../core/error-families/run-errors.js";
import { SteerOutcome } from "../core/observability.js";
import type { AppDeps } from "./app-deps.js";
import { executionEventAt } from "./run-events.js";
import { steerReported } from "./steer-report.js";
import type { TreeState } from "./tree-move-types.js";

/**
 * An operator's directive no agent read when its tree ended (#1529): cleared from the tree's fence row and
 * told as `steer-missed-target-agent` — never delivered to another agent, never the workflow's failure.
 * Both the tree's end (`forgetTree`, after the root's record is terminal) and a steer that lands as the tree
 * ends (`app.steer`, after its record is written) clear it by compare-and-set, so it is told once whichever
 * comes first, and no directive outlives its tree.
 */

/** Clears the tree's unread directive and tells it missed; `true` when one was there (read or not). */
export async function missedSteerCleared(deps: AppDeps, state: TreeState): Promise<boolean> {
  const seam = deps.steering;
  if (seam === undefined) return false;
  const tree = { tenantId: state.tenantId, rootExecutionId: state.runId };
  const pending = await seam.leases.pendingSteerOf(tree);
  if (pending === undefined) return false;
  const cleared = await seam.leases.clearSteer(tree, pending.steerId);
  // a directive an agent claimed was read: it was told consumed then
  if (cleared === undefined || cleared.claimKey !== undefined) return true;
  await steerReported(seam, deps.observer, executionEventAt(state, deps), {
    ...tree,
    steerId: cleared.steerId,
    outcome: SteerOutcome.MissedTargetAgent,
    targetAgent: cleared.targetAgent,
  });
  return true;
}

/**
 * A steer that may have landed after its tree ended (#1529): when the root's record is no longer live, the
 * directive is cleared (told missed, once) and the call refused — the thread took no directive.
 */
export async function assertSteeredLive(deps: AppDeps, state: TreeState): Promise<void> {
  const record = await deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
  if (record?.status === "running" || record?.status === "paused") return;
  await missedSteerCleared(deps, state);
  throw new ExecutionError.AlreadyTerminal({
    message: `thread "${state.threadId}" ended while it was steered: the directive was delivered to no agent`,
  });
}
