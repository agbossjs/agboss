import { duringChange, withinChange } from "../core/made-change.js";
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

/** Clears the tree's unread directive and tells it missed; the id of the one it cleared unread, none when there was none. */
export async function missedSteerCleared(
  deps: AppDeps,
  state: TreeState,
): Promise<string | undefined> {
  const seam = deps.steering;
  const tree = { tenantId: state.tenantId, rootExecutionId: state.runId };
  const pending = await seam.leases.pendingSteerOf(tree);
  if (pending === undefined) return undefined;
  const cleared = await seam.leases.clearSteer(tree, pending.steerId);
  // a directive an agent claimed was read: it was told consumed then
  if (cleared === undefined || cleared.claimKey !== undefined) return undefined;
  await steerReported(seam, deps.observer, executionEventAt(state, deps), {
    ...tree,
    steerId: cleared.steerId,
    outcome: SteerOutcome.MissedTargetAgent,
    targetAgent: cleared.targetAgent,
  });
  return cleared.steerId;
}

/**
 * A steer that may have landed after its tree ended (#1529): when the root's record is no longer live, the
 * directive is cleared (told missed, once) and the call refused. Only a directive this call cleared unread
 * is known to have reached no agent; one that was claimed, or is gone already, may have been read before the
 * tree ended, and the refusal says so (#1626).
 */
export async function assertSteeredLive(
  deps: AppDeps,
  state: TreeState,
  steerId: string,
): Promise<void> {
  const isUnread = await withinChange(async () => {
    const record = await deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
    if (record?.status === "running" || record?.status === "paused") return undefined;
    return (await missedSteerCleared(deps, state)) === steerId;
  });
  if (isUnread === undefined) return;
  const ended = `thread "${state.threadId}" ended while it was steered`;
  if (isUnread)
    throw new ExecutionError.AlreadyTerminal({
      message: `${ended}: the directive was delivered to no agent`,
    });
  throw duringChange(
    new ExecutionError.AlreadyTerminal({
      message: `${ended}: an agent may have read the directive before`,
    }),
  );
}
