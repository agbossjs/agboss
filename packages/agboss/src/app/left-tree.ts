import type { Turn } from "../turns/index.js";
import { VariantUnavailableError } from "../flow/runtime/hold-errors.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { NotPausedError } from "../run/resume-agent.js";
import { currentOutputOf } from "./current-output.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { rootTakeOf } from "./execution-leases.js";
import { heldAtPlan, raisedHold, restingOutputOf } from "./framework-hold.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";

/**
 * A tree this instance may not move (#1665, ADR-0048): it is pinned to another build, or to a profile that is not run here. What
 * was asked is recorded — an answer, a lifted pause — and the move is left to an instance of its own; with none left, it is held.
 */

/** Where a left tree is, for the call that recorded something on it: its rest, or its last checkpoint while its own instance moves it. */
export async function leftOutputOf(
  { deps, paused }: Pick<TreeMoveParts, "deps" | "paused">,
  state: TreeState,
): Promise<ExecutionOutput> {
  try {
    return await currentOutputOf(deps, paused, state);
  } catch (error) {
    if (!(error instanceof NotPausedError)) throw error;
    return restingOutputOf(deps, state);
  }
}

/** What a look at a left tree found: an instance moves it now, nobody does, or it was held by this look. */
export type LeftLook = "busy" | "free" | "held";

/** Looks at a left tree under its lease; `isDue`: it waited long enough for an instance of its own and is held, naming `what` is gone. */
export type LookAtLeft = (record: Turn, what: string, isDue: boolean) => Promise<LeftLook>;

export const lookAtLeftOf =
  (parts: Pick<TreeMoveParts, "deps" | "leases">): LookAtLeft =>
  async (record, what, isDue) => {
    const { runId, threadId, tenantId } = record;
    if (runId === null) return "busy";
    const startedVersion = record.configVersion ?? parts.deps.config.version;
    const state = { runId, threadId, tenantId, startedVersion };
    const take = rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Recovered);
    const lease = await parts.leases.tryHold(treeOf(state), take);
    if (lease === undefined) return "busy";
    try {
      if (!isDue) return "free";
      parts.deps.log.warn(
        "experiment.variant-gone",
        `execution ${runId} is pinned to ${what}, which no instance runs any more`,
        { executionId: runId, tenantId },
      );
      const isRunning = record.status === (ExecutionRecordStatus.Running as string);
      if (isRunning) await heldAtPlan(parts, state, lease, new VariantUnavailableError(what));
      else await raisedHold(parts, state, HoldReason.VariantUnavailable);
      return "held";
    } finally {
      await lease.release();
    }
  };
