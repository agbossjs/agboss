import type { UsageRecord } from "../../finops/usage.js";
import { executionGraphOf, type ExecutionGraph } from "../../flow/runtime/build.js";
import {
  WRITTEN_MODES,
  asRootRun,
  checkpointAt,
  isExecutionState,
  valuesWritten,
} from "../../flow/runtime/child-thread.js";
import { lostBeforeOf, lostSpendConfig } from "../../flow/runtime/lost-spend-store.js";
import type { RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "../../flow/runtime/state.js";
import type { GraphDeps } from "../../graph/deps.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { Command } from "../../langchain-adapter/graph.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { drainRun, outcomeError } from "../../run/execute.js";
import { hasGraphEnded } from "../../run/graph-end.js";
import { leaveLostSpend } from "../../run/lost-spend.js";
import { settledAfterGraph } from "../../run/pass-wait.js";
import { runConfig } from "../../run/paused.js";
import { continuedExecutionBudgets, recorder } from "../../run/run-budgets.js";
import { isHandedOver } from "../handed-over.js";
import type { AppDeps } from "../app-deps.js";

/**
 * One pass of a queued child on its worker (`queued-child-run.ts`): its graph run under the tree's budgets, and what a
 * pass that stopped or failed had spent kept for whoever goes on with the child or ends it (#1872).
 */

/** How a pass left the child: resting at a pause, or ended with its last state. */
export interface StreamedPass {
  readonly rests: boolean;
  readonly last?: ExecutionStateType | undefined;
}

export const passOf = (
  snapshot: Awaited<ReturnType<ExecutionGraph["getState"]>>,
): StreamedPass => ({
  rests: !hasGraphEnded(snapshot),
  last: isExecutionState(snapshot.values) ? snapshot.values : undefined,
});

/**
 * One run of the child's graph from `input`, drained: how it left the child, read at the checkpoint
 * it wrote last — never the thread's greatest id (#661, `child-thread.ts`).
 */
async function passRunOf(
  graph: ExecutionGraph,
  config: Parameters<typeof checkpointAt>[0],
  input: ExecutionStateUpdate | Command | null,
  drain: (states: AsyncIterable<ExecutionStateType>) => Promise<unknown>,
): Promise<StreamedPass> {
  const written: { id?: string } = {};
  await asRootRun(() =>
    settledAfterGraph(config, async () => {
      const chunks = await graph.stream(input, { ...config, streamMode: WRITTEN_MODES });
      await drain(valuesWritten(chunks, written));
    }),
  );
  return passOf(await asRootRun(() => graph.getState(checkpointAt(config, written))));
}

/** What a pass of the child starts from: what the tree spent, and what of it the child's state does not hold. */
interface PassStart {
  readonly input: ExecutionStateUpdate | Command | null;
  readonly spent: readonly UsageRecord[];
  readonly waiting?: readonly UsageRecord[];
}

/**
 * The tree may have ended while this worker still stopped: what it kept then is nobody's, and would outlive the tree. A
 * tree is forgotten in the order rows, checkpoint, keys (`forgetTree`): with both first gone its keys are nobody's, and
 * with the checkpoint still there its forgetting has yet to delete them. So a key kept at any moment
 * goes; only a worker that dies between its save and this look leaves one, until its tenant's or its tree's data is erased.
 */
export async function forgottenIfTreeEnded(
  { compensation, pause, remoteChildren, log }: AppDeps,
  { tenantId, executionId, rootExecutionId }: QueuedChildExecution,
): Promise<void> {
  const trees = compensation?.trees;
  if (trees === undefined || pause === undefined || remoteChildren === undefined) return;
  try {
    const row = await remoteChildren.queue.findByTenantIdAndExecutionId(tenantId, executionId);
    if (row !== undefined) return;
    if ((await pause.checkpointer.getTuple(runConfig(rootExecutionId, tenantId))) !== undefined)
      return;
    await trees.deleteAllInTree({ tenantId, rootExecutionId });
  } catch (error) {
    const text = `what child execution ${executionId} kept of its spend could not be deleted after its tree ended: ${String(error)}`;
    log.warn("cost.lost-spend-unkept", text, { executionId, tenantId });
  }
}

/** One pass of the child under its budgets; what one that stops or fails had spent is kept in the tree's keys. */
export async function budgetedPass(
  childDeps: GraphDeps<string>,
  rootDeps: AppDeps,
  row: QueuedChildExecution,
  { initial }: RemoteChildRun,
  at: { readonly config: RunnableConfig; readonly signal: AbortSignal },
  { input, spent, waiting }: PassStart,
): Promise<StreamedPass> {
  const { tenantId, executionId, rootExecutionId } = row;
  const tree = { tenantId, rootExecutionId };
  const lostBefore = await lostBeforeOf(rootDeps, tree, executionId, spent);
  const before = [...spent, ...lostBefore];
  const { meter } = await continuedExecutionBudgets(
    rootDeps,
    initial.budgets,
    before,
    undefined,
    tenantId,
  );
  const graph = executionGraphOf(childDeps, { budgets: meter });
  const own: UsageRecord[] = [];
  const record = recorder(meter, own);
  const configurable = { ...at.config.configurable, ...lostSpendConfig(lostBefore) };
  try {
    return await passRunOf(graph, { ...at.config, configurable }, input, (states) =>
      drainRun(states, record, spent, executionId),
    );
  } catch (error) {
    const cause = outcomeError(error, at.signal);
    const pass = {
      runId: executionId,
      tenantId,
      rootExecutionId,
      meter,
      spent: own,
      held: spent,
    };
    await leaveLostSpend(rootDeps, { ...pass, waiting, lostBefore, thrown: error, cause });
    if (!isHandedOver(cause)) await forgottenIfTreeEnded(rootDeps, row);
    throw error;
  }
}
