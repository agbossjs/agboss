import type { ExecutionStateType } from "../flow/runtime/state.js";
import type { Turn } from "../turns/index.js";
import { ExecutionStatus } from "../app/types.js";
import { isInitialUnapplied } from "./continue-agent.js";
import { runOutputOf, stoppedAt } from "./finish.js";
import { runConfig } from "./paused.js";
import { waitingInterruptsOf } from "./waiting-pauses.js";
import { readingGraphOf } from "./run-budgets.js";
import type { AgentExecutionDeps, AgentExecutionOutput } from "./types.js";

/**
 * The paused run of `record`'s execution read from its last checkpoint (#1889): what its last rest stored, for an execution
 * whose row the store does not keep — a newer execution of its thread rests there. `undefined` when it waits at no pause.
 */
export async function restedRunOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  record: Pick<Turn, "id" | "threadId" | "tenantId">,
  runId: string,
): Promise<AgentExecutionOutput | undefined> {
  const { pause } = deps;
  if (pause === undefined) return undefined;
  const { threadId, tenantId, id: turnId } = record;
  const graph = readingGraphOf(deps);
  const tree = { tenantId, runId };
  if ((await waitingInterruptsOf(graph, tree)).length === 0) return undefined;
  const snapshot = await graph.getState(runConfig(runId, tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state, none for a tree that has no checkpoint
  const read = snapshot.values as Partial<ExecutionStateType>;
  if (read.start === undefined || isInitialUnapplied(read)) return undefined;
  const state = snapshot.values as ExecutionStateType;
  const { usage, pending } = await stoppedAt(graph, pause, tree, state);
  const ids = { threadId, tenantId, runId, turnId };
  return runOutputOf(deps, ids, state, {
    status: ExecutionStatus.Paused,
    budgetUsd: state.budgetUsd,
    usage,
    pending,
  });
}
