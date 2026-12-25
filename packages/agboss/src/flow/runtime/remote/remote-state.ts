import { LedgerState, ledgerMarkOf } from "../../../finops/ledger-mark.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { ExecutionGraph } from "../build.js";
import { asRootRun, atLeafCheckpoint, isExecutionState, rootConfigOf } from "../child-thread.js";
import type { ExecutionStateType } from "../state.js";

/** What a parent reads of a child another instance ran: its state and what it spent. */

/** The child's last state on its own thread. */
export async function lastStateOf(
  graph: ExecutionGraph,
  config: RunnableConfig,
  thread: string,
): Promise<ExecutionStateType | undefined> {
  // its leaf checkpoint, never the greatest id (#661, `child-thread.ts`)
  const at = await atLeafCheckpoint(graph.checkpointer, rootConfigOf(config, thread));
  const snapshot = await asRootRun(() => graph.getState(at));
  return isExecutionState(snapshot.values) ? snapshot.values : undefined;
}

/**
 * The child's state with its own calls marked as in the ledger (#333 PR 3): the worker recorded
 * them as they were made, so its parent's pass counts them and never writes them again — one its
 * pass wrote under an id keeps its mark (counted by that id, #727), the others are recorded
 * elsewhere (counted by what they are, #685).
 */
export const recordedElsewhere = <TState extends Pick<ExecutionStateType, "usage">>(
  state: TState,
  inheritedUsage: number,
): TState => ({
  ...state,
  usage: state.usage.map((record, index) =>
    index < inheritedUsage || ledgerMarkOf(record) !== undefined
      ? record
      : { ...record, ledger: { state: LedgerState.RecordedElsewhere } },
  ),
});
