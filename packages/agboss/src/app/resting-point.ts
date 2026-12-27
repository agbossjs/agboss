import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { RestingPoint } from "../resume/resume-problems.js";
import type { AppDeps } from "./app-deps.js";
import { treesReadBy } from "./recent-ids.js";

/** A pause's resting point (`workflow`, `nodeId`). */
export type PausePoint = Pick<PauseRecord, "workflow" | "nodeId">;

/** Distinct `(workflow, nodeId)` resting points named by `pauses`, in first-seen order. */
export function pausePointsOf(pauses: readonly PausePoint[] | undefined): readonly RestingPoint[] {
  // Stryker disable next-line ConditionalExpression: equivalent: empty pauses runs the loop zero times and returns []
  if (pauses === undefined || pauses.length === 0) return [];
  const byKey = new Map<string, RestingPoint>();
  for (const { workflow, nodeId } of pauses)
    byKey.set(`${workflow}\0${nodeId}`, { workflow, node: nodeId });
  return [...byKey.values()];
}

/**
 * Where a root that is not at a pause rests — recovery's and the expiry's question (#1465): the node its checkpoint
 * says the execution goes to next, else the last it visited. Read from the checkpoint only when the builds' snapshots
 * differ; `undefined` when the checkpoint holds neither (the decision then fails closed).
 */
export async function restingPointOfRoot(
  deps: AppDeps,
  root: { readonly tenantId: string; readonly runId: string; readonly workflow: string },
): Promise<RestingPoint | undefined> {
  const snapshot = await readingGraphOf(deps).getState(runConfig(root.runId, root.tenantId));
  treesReadBy(deps).add(root.runId);
  // LangGraph boundary: a checkpoint's values are the flow's own state
  const { next, path } = snapshot.values as Partial<ExecutionStateType>;
  const node = next === undefined || next === "" ? path?.at(-1) : next;
  return node === undefined ? undefined : { workflow: root.workflow, node };
}
