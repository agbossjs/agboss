import { joinedSpend } from "../finops/pass-spend.js";
import type { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import { INTERRUPT } from "../langchain-adapter/graph.js";
import type { ExecutionGraph } from "../flow/runtime/build.js";
import type { AgentLoopStateType } from "../graph/agent-loop/state.js";
import type { RunServices } from "../core/run-context.js";
import type { UsageRecord } from "../finops/usage.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { recordedElsewhere } from "../flow/runtime/remote/remote-state.js";
import { childGraphOf, childThreadIn, waitingForOf } from "../flow/runtime/child-thread.js";

/** The `configurable` of a run: the caller's own keys, then the checkpoint thread and run services. */
export type RunConfigurable = Record<string, unknown> & { readonly thread_id: string };

/**
 * LangGraph checkpoint thread = the run id (not the conversation thread); with services, the run's
 * `RunContext` (`configurable.run`) and the services its nodes read — over the caller's `configurable`.
 * The tenant is never optional: a tenant-scoped saver (decision 61) reads under the config's tenant, a config
 * that names none reads under "default" and misses every other tenant's run, so every read and write names it.
 */
export const runConfig = (
  runId: string,
  tenantId: string,
  services?: RunServices,
  configurable: Readonly<Record<string, unknown>> = {},
): { configurable: RunConfigurable } => ({
  configurable: { ...configurable, ...services, tenant_id: tenantId, thread_id: runId },
});

/** A run with nodes left in its checkpoint is waiting for an approval. */
export async function isWaiting(
  graph: ExecutionGraph,
  run: { readonly runId: string; readonly tenantId: string },
): Promise<boolean> {
  const snapshot = await graph.getState(runConfig(run.runId, run.tenantId));
  if (snapshot.next.length > 0) return true;
  // a task that took a resume and stopped at a later interrupt of its own (#1571: a lift's new ask after an expired
  // one) is no `next` of LangGraph's — it counts the resume as a write — yet it waits at that interrupt
  const finished = await finishedTaskIdsOf(graph.checkpointer, run);
  return snapshot.tasks.some((task) => task.interrupts.length > 0 && !finished.has(task.id));
}

/**
 * A step a run waits in: an agent loop's own spend so far (what it added to the usage it was
 * handed), or none for a step that waits at its own interrupt — a question role's (#659). The ended steps of a
 * waiting child are one too (#1872).
 */
export interface PausedLoop {
  readonly usage: readonly UsageRecord[];
}

/** An agent loop's checkpoint as the step it waits in (exported for its unit test, #1366). */
export const loopOf = (state: AgentLoopStateType): PausedLoop => ({
  usage: state.usage.slice(state.from.usage),
});

/** A checkpoint's state as LangGraph reads it, with its tasks (a child's own, #263). */
type Snapshot = Awaited<ReturnType<ExecutionGraph["getState"]>>;

const isSnapshot = (value: unknown): value is Snapshot =>
  typeof value === "object" && value !== null && "tasks" in value && "values" in value;

/** The namespace a snapshot was read under: `""` at the root, a child's own below it. */
const namespaceOf = (snapshot: Snapshot): string => {
  const namespace: unknown = snapshot.config.configurable?.checkpoint_ns;
  return typeof namespace === "string" ? namespace : "";
};

/** Where the paused loops are read: the graph, its checkpoints, the run, the open interrupts. */
interface PausedSearch {
  readonly graph: ExecutionGraph;
  readonly checkpointer: BaseCheckpointSaver;
  readonly runId: string;
  readonly tenantId: string;
  /** The open interrupts, for the steps that wait at one; without it, every step that has not finished. */
  readonly isOpen?: ((interruptValue: unknown) => boolean) | undefined;
  /** Below a child that runs on any instance: its worker wrote the spend to the ledger. */
  readonly isRemote: boolean;
}

/** The channels a task writes when it does not finish: its interrupt, the resume it was given, its error. */
export const UNFINISHED_WRITES: ReadonlySet<string> = new Set([
  INTERRUPT,
  "__resume__",
  "__error__",
]);

/**
 * The tasks of the thread's pending superstep that already wrote their result to its checkpoint
 * (#939): LangGraph keeps listing such a task's old interrupt until the whole superstep ends — a
 * parallel branch that took its answer while its siblings still wait — but it waits for nothing.
 */
export async function finishedTaskIdsOf(
  saver: BaseCheckpointSaver | boolean | undefined,
  run: { readonly runId: string; readonly tenantId: string },
): Promise<ReadonlySet<string>> {
  if (typeof saver !== "object") return new Set();
  const tuple = await saver.getTuple(runConfig(run.runId, run.tenantId));
  const writes = tuple?.pendingWrites ?? [];
  return new Set(
    writes.filter(([, channel]) => !UNFINISHED_WRITES.has(channel)).map(([taskId]) => taskId),
  );
}

/** A checkpoint of a child execution: its state holds the child's identity (#263 S24). */
const isChildState = (values: unknown): boolean =>
  typeof values === "object" && values !== null && "child" in values && values.child !== undefined;

/** A child waited for on its own thread (ADR-0022): its graph and its snapshot. */
interface WaitedChild {
  readonly snapshot: Snapshot;
  readonly search: PausedSearch;
}

/** The child a task waits for, read with its parent's. */
async function waitedChildOf(
  task: Snapshot["tasks"][number],
  search: PausedSearch,
): Promise<WaitedChild | undefined> {
  for (const pending of task.interrupts) {
    const waiting = waitingForOf(pending.value);
    if (waiting === undefined) continue;
    const graph = await childGraphOf(search.graph, waiting);
    if (graph === undefined) return undefined;
    const snapshot = await graph.getState(runConfig(waiting.thread, search.tenantId), {
      subgraphs: true,
    });
    const isRemote = search.isRemote || waiting.remote === true;
    return { snapshot, search: { ...search, graph, runId: waiting.thread, isRemote } };
  }
  return undefined;
}

/** The child of the node on its own thread; a recursion is no node's subgraph, but the graph itself. */
async function childAt(node: string, thread: string, search: PausedSearch): Promise<WaitedChild> {
  const own = await childGraphOf(search.graph, { thread, node, isRecursive: false });
  const graph = own ?? search.graph;
  const snapshot = await graph.getState(runConfig(thread, search.tenantId), { subgraphs: true });
  return { snapshot, search: { ...search, graph, runId: thread } };
}

/** What a waiting child spent in the steps it ended: its parent's state has it only once the child ends (#1872). */
function endedStepsOf({ values }: Snapshot, isRemote: boolean): readonly PausedLoop[] {
  // LangGraph boundary: a child's checkpoint holds its own flow's state
  const { child, usage = [] } = values as Partial<ExecutionStateType>;
  const inherited = child?.inheritedUsage ?? 0;
  const held = isRemote ? recordedElsewhere({ usage }, inherited).usage : usage;
  const own = held.slice(inherited);
  return own.length === 0 ? [] : [{ usage: own }];
}

/** What a child's steps hold, with what it spent before them; none of either when an open interrupt is asked for and none is. */
async function childLoopsIn({ snapshot, search }: WaitedChild): Promise<readonly PausedLoop[]> {
  const loops = await loopsIn(snapshot, search);
  const isAsked = search.isOpen === undefined || loops.length > 0;
  return !isAsked ? [] : [...endedStepsOf(snapshot, search.isRemote), ...loops];
}

/** The agent loops the open interrupts of `snapshot` wait in — inside a child, the child's own and its ended steps. */
async function loopsIn(snapshot: Snapshot, search: PausedSearch): Promise<readonly PausedLoop[]> {
  const { checkpointer, runId, tenantId, isOpen } = search;
  const waited = await Promise.all(snapshot.tasks.map((task) => waitedChildOf(task, search)));
  const inChildren = await Promise.all(
    waited.flatMap((child) => (child === undefined ? [] : [childLoopsIn(child)])),
  );
  const finished = await finishedTaskIdsOf(checkpointer, { runId, tenantId });
  const tasks = snapshot.tasks.filter(
    (candidate) =>
      !finished.has(candidate.id) &&
      (isOpen === undefined
        ? waited[snapshot.tasks.indexOf(candidate)] === undefined
        : candidate.interrupts.some((pending) => isOpen(pending.value))),
  );
  const parent = namespaceOf(snapshot);
  const loops = await Promise.all(
    tasks.map(async (task): Promise<readonly PausedLoop[]> => {
      const own = `${task.name}:${task.id}`;
      const namespace = parent === "" ? own : `${parent}|${own}`;
      const config = {
        configurable: { tenant_id: tenantId, thread_id: runId, checkpoint_ns: namespace },
      };
      const tuple = await checkpointer.getTuple(config);
      // a child under way on its own thread, that no interrupt names: its parent's pass was stopped while it ran
      const thread = childThreadIn(tuple?.checkpoint.channel_values);
      if (thread !== undefined) return childLoopsIn(await childAt(task.name, thread, search));
      // a child workflow's node (#263): its own snapshot, read with the root's; the loops are below it
      if (isSnapshot(task.state)) return childLoopsIn({ snapshot: task.state, search });
      // A recursion (#264): the workflow's own graph, run from the registry — read it the same way
      if (isChildState(tuple?.checkpoint.channel_values)) {
        const snapshot = await search.graph.getState(config, { subgraphs: true });
        return childLoopsIn({ snapshot, search });
      }
      // no checkpoint under the task: the flow's node waits at its own interrupt (a question, #659)
      if (tuple === undefined) return [{ usage: [] }];
      // LangGraph boundary: checkpoint values are untyped; they are the agent loop's own state
      return [loopOf(tuple.checkpoint.channel_values as AgentLoopStateType)];
    }),
  );
  return [...loops.flat(), ...inChildren.flat()];
}

/**
 * The agent loops a paused run waits in — one per waiting step: parallel branches pause each in
 * their own (#267). A loop is a subgraph run inside its flow node, so its spend lives in its own
 * checkpoint — LangGraph keeps it under the namespace `<node>:<task id>` of the interrupted task —
 * until the agent node finishes. Only tasks with an open pause (`isOpen`) wait: a task that took
 * its decision and finished still lists its old interrupt until the superstep ends. A pause inside
 * a child workflow (#263) is found the same way below the child's node, at any depth — on the
 * child's own thread, through its parent's waiting marker (ADR-0022).
 */
export async function pausedLoopsOf(
  graph: ExecutionGraph,
  checkpointer: BaseCheckpointSaver,
  run: { readonly runId: string; readonly tenantId: string },
  isOpen: (interruptValue: unknown) => boolean,
): Promise<readonly PausedLoop[]> {
  const { runId, tenantId } = run;
  const snapshot = await graph.getState(runConfig(runId, tenantId), { subgraphs: true });
  return loopsIn(snapshot, { graph, checkpointer, runId, tenantId, isOpen, isRemote: false });
}

/**
 * What a paused run has spent: the flow's own usage and, of every paused loop, what the loop added
 * to the usage it was handed — each branch's own spend once, all of them summed (#267).
 */
export const pausedUsageOf = (
  flowUsage: readonly UsageRecord[],
  loops: readonly PausedLoop[],
): readonly UsageRecord[] =>
  joinedSpend(
    flowUsage,
    loops.flatMap((loop) => loop.usage),
  );

/** The spend of a run that its root's state does not hold: of every step that has not finished, at any depth. */
export async function unfinishedSpendOf(
  graph: ExecutionGraph,
  run: { readonly runId: string; readonly tenantId: string },
): Promise<readonly UsageRecord[]> {
  const { checkpointer } = graph;
  if (typeof checkpointer !== "object") return [];
  const { runId, tenantId } = run;
  const snapshot = await graph.getState(runConfig(runId, tenantId), { subgraphs: true });
  const search = { graph, checkpointer, runId, tenantId, isRemote: false };
  return pausedUsageOf([], await loopsIn(snapshot, search));
}
