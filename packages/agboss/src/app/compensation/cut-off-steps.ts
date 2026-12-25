import { idempotencyKeyOf } from "../../flow/context/idempotency.js";
import { asRootRun } from "../../flow/runtime/child-thread.js";
import { entriesInCheckpoint } from "../../flow/runtime/compensation/checkpoint-entries.js";
import type { CutOffStep } from "../../flow/runtime/compensation/completed-step.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { branchLaunchOf, branchStateOf } from "../../flow/runtime/launch/branch-view.js";
import type { BranchTicket } from "../../flow/runtime/launch/records.js";
import type { ExecutionStateType } from "../../flow/runtime/state.js";
import { runConfig } from "../../run/paused.js";
import { readingGraphOf } from "../../run/run-budgets.js";
import { depsOfNamespace, type TreeUndoSites } from "./tree-undo-sites.js";

/** The steps an execution was at when it was cancelled (#1843), read from its newest checkpoint: each with the state it began from. */

/** What is read of a checkpoint's next task. */
interface NextTask {
  readonly id: string;
  readonly name: string;
  readonly path?: readonly unknown[] | undefined;
}

/** The channels of a task's write that do not say it ended: the answer it was resumed with, and what cut it off. */
const NOT_ENDED: ReadonlySet<string> = new Set(["__resume__", "__error__"]);

/** A branch of the launch in flight, on its own view of the state. */
function branchStepOf(
  graph: RuntimeGraph,
  state: ExecutionStateType,
  node: CutOffStep["node"],
  ticket: BranchTicket,
): CutOffStep {
  const owner = branchLaunchOf(state, graph.launches);
  const { nodeId, visitNumber, itemIndex, copyNumber, index: branchIndex } = ticket;
  return {
    ...{ node, nodeId, visitNumber, itemIndex, copyNumber },
    state: branchStateOf(state, owner.launch, ticket, []),
    branch: { launchId: owner.ticket.launchId, branchIndex },
  };
}

/** The visit a task is: a node's own, or a branch of the launch, dispatched in the order of its ticket. */
function stepOf(
  graph: RuntimeGraph,
  state: ExecutionStateType,
  { name, path }: NextTask,
): CutOffStep | undefined {
  const node = graph.nodes.get(name);
  if (node === undefined) return undefined;
  const place = path?.[1];
  const ticket = typeof place === "number" ? state.launch?.branches[place] : undefined;
  if (ticket?.node === name) return branchStepOf(graph, state, node, ticket);
  const visitNumber = (state.visits[name] ?? 0) + 1;
  return { node, nodeId: node.id, visitNumber, copyNumber: 1, state };
}

function errorNameOf(value: unknown): string {
  if (typeof value !== "object" || value === null || !("name" in value)) return "";
  return typeof value.name === "string" ? value.name : "";
}

function errorWritesOf(
  writes: readonly (readonly [string, string, unknown])[],
): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const [id, channel, value] of writes)
    if (channel === "__error__") found.set(id, errorNameOf(value));
  return found;
}

/** The steps by their idempotency keys, without those that ended; `undefined` for an execution without a checkpoint. */
export async function cutOffStepsOf(
  { deps, state }: TreeUndoSites,
  executionId: string,
): Promise<ReadonlyMap<string, CutOffStep> | undefined> {
  const saver = deps.pause?.checkpointer;
  if (saver === undefined) return undefined;
  const { runId, tenantId } = state;
  const all = await entriesInCheckpoint(saver, runConfig(runId, tenantId), runId);
  const found = all.find((each) => each.executionId === executionId);
  if (found === undefined) return undefined;
  const own = depsOfNamespace(deps, found.namespace);
  const snapshot = await asRootRun(() => readingGraphOf(own).getState(found.at));
  const writes = (await saver.getTuple(found.at))?.pendingWrites ?? [];
  const ended = new Set(writes.filter(([, channel]) => !NOT_ENDED.has(channel)).map(([id]) => id));
  const errorWrites = errorWritesOf(writes);
  const steps = new Map<string, CutOffStep>();
  for (const task of snapshot.tasks) {
    if (ended.has(task.id)) continue;
    // LangGraph boundary: a checkpoint's values are the flow's own state
    const step = stepOf(own.graph, snapshot.values as ExecutionStateType, task);
    if (step === undefined) continue;
    const errorName = errorWrites.get(task.id);
    const withEnding: CutOffStep =
      errorName === undefined ? step : { ...step, errorWrite: { name: errorName } };
    const { nodeId, visitNumber, itemIndex } = step;
    steps.set(idempotencyKeyOf({ executionId, nodeId, visitNumber, itemIndex }), withEnding);
  }
  return steps;
}
