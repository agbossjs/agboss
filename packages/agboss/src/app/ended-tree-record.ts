import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { joinedSpend } from "../finops/pass-spend.js";
import { totalCost, type UsageRecord } from "../finops/usage.js";
import type { FrameLease } from "../flow/context/frame.js";
import { treeLostError, writtenEnd } from "../run/ended-record.js";
import { runningOutcome } from "../run/execute.js";
import { executionVersions } from "../run/versions.js";
import { RecordEnd, type Turn } from "../turns/index.js";
import { usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";
import { checkpointOf } from "./cancelled-output.js";
import { endedOutcomeOf } from "./ended-outcome.js";
import { isStop, reasonOfError, STOPPED_STOP_REASON } from "./interrupt-requests.js";
import type { TreeState } from "./tree-move-types.js";
import type { EndLease } from "./undo-takeover.js";

/**
 * Ending the root's record under its lease (`ended-tree.ts`): refuses a holder that lost the tree
 * (#1850), and writes the first-pass terminal row when none existed yet (#807 AC2).
 */

/**
 * Ends the record under the root's lease; `true` when this call did (it is the one). A holder that lost the tree is refused
 * (#1850) and hands over: whoever holds the tree goes on with it, so nothing of it is forgotten here. One that ended meanwhile
 * under this lease is only cleaned up.
 */
async function endedRecord(
  deps: AppDeps,
  state: TreeState,
  { id: turnId, route, costUsd: lastCost }: Turn,
  end: { readonly error: Error; readonly lease: FrameLease; readonly lost: readonly UsageRecord[] },
): Promise<boolean> {
  const { runId } = state;
  const { error, lease, lost } = end;
  const { usage } = await checkpointOf(deps, state);
  // its record's cost is of its last rest: a pass handed over since wrote its steps' into the checkpoint alone
  const costUsd = usd(Math.max(lastCost, totalCost(joinedSpend(usage, lost))));
  // the operator's reason goes to the thread's status history with the record's end (#1341d)
  const context = { reason: reasonOfError(error) };
  const ending = { turns: deps.turns, lease };
  const outcome = endedOutcomeOf({ route, costUsd }, error);
  const written = await writtenEnd(ending, { runId, turnId }, outcome, context);
  if (written === RecordEnd.LeaseLost) throw treeLostError(runId);
  return written === RecordEnd.Written;
}

/** Ends an existing root record, or writes a terminal first-pass cancelled/stopped row when none existed yet. */
export async function endRecordOf(
  deps: AppDeps,
  state: TreeState,
  record: Turn | undefined,
  ended: Error,
  lease: EndLease,
  lost: readonly UsageRecord[],
  isFirstPass?: boolean,
): Promise<boolean> {
  if (record !== undefined) return endedRecord(deps, state, record, { error: ended, lease, lost });
  if (isFirstPass !== true || !isExecutionCancelled(ended)) return false;
  const outcome = runningOutcome([], usd(0));
  const stopReason = isStop(ended) ? STOPPED_STOP_REASON : ended.message;
  const status = isStop(ended) ? ("stopped" as const) : ("cancelled" as const);
  const { runId, threadId, tenantId } = state;
  const base = { runId, threadId, tenantId, workflow: deps.config.name, task: "", replayOf: null };
  const recordEnd = { ...base, ...executionVersions(deps), ...outcome, status, stopReason };
  const { isNew } = await deps.turns.appendIfRunAbsent(recordEnd);
  return isNew;
}
