import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import type { RestingPoint } from "../resume/resume-problems.js";
import type { AppDeps } from "./app-deps.js";
import { treesReadBy } from "./recent-ids.js";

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
