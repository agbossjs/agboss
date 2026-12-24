import { ComponentKind } from "./records.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import { END, Send, START, StateGraph } from "../../langchain-adapter/graph.js";
import { answerReadingOf, loopPoliciesOf } from "./loop-policies.js";
import { agentDefinitions } from "../../graph/agent-definitions.js";
import { workflowIdentityOf } from "./workflow-keys.js";
import { seamApprovalOf } from "./seam-approval.js";
import {
  agentLoopGraph,
  noJudges,
  type AgentDefinition,
  type AgentLoopGraph,
} from "../../graph/agent-loop/index.js";
import { RecursionDecider } from "../analyse/recursion.js";
import { lastLevelAnswerTools, recursiveBranchOf } from "./soft-stop.js";
import { agentRunner, type AgentLoops } from "./runners/agent.js";
import type { GraphDeps } from "../../graph/deps.js";
import type { Class } from "../../components/injection.js";
import { settledSaverOf, type BudgetMeter } from "../../budgets/execution-budgets.js";
import { isCodeRouterNode, type RuntimeNode } from "./graph-model.js";
import { lazyQuestionRunner, type NodeRunner } from "./node-runner.js";
import { actionRunner } from "./runners/action.js";
import { finishRunner } from "./runners/finish.js";
import { codeRouterRunner } from "./runners/code-router.js";
import { routerRunner } from "./runners/router.js";
import { startRunner } from "./runners/start.js";
import { branchNode } from "./launch/branch-runner.js";
import { branchInputOf } from "./launch/branch-view.js";
import { joinNode } from "./launch/join-node.js";
import { LAUNCH_NEXT } from "./launch/launch-exit.js";
import { ExecutionState, type ExecutionStateType, type ExecutionStateUpdate } from "./state.js";
import { visitNode } from "./visit.js";
import { failureNoted } from "./run-failure.js";
import { childRunner, type ChildGraph } from "./child.js";
import { ChildWorkflowUnavailableError } from "./child-errors.js";
import { nodeDepsOf } from "./node-deps.js";
import { nodeOptionsOf, recursiveChildOf, type OwnGraph } from "./recursive-child.js";
import { TreeSlotRegistry } from "./launch/launch-registry.js";
import { replayedRunner } from "./step-replay.js";

/**
 * One LangGraph `StateGraph` per workflow (#272 → Runtime): a node per component, its id the
 * component's `name`; the execution enters at the start it was given and every node's conditional
 * edge follows the way out it chose (`next`), a finish ending it. A parallel launch (#273 S20) sends
 * each of its branches as one `Send` of the same superstep to its node, and every branch goes on to
 * the launch's join node. LangGraph's `recursionLimit` is a safety net far above the steps limit,
 * never the limit a user sees.
 */

/** What one pass of an execution is held to besides its workflow's steps: its budgets (#261). */
export interface RunLimits {
  readonly budgets: BudgetMeter;
}

/** A pass's limits with its trees' concurrency caps (#264), made once per pass. */
interface PassLimits extends RunLimits {
  readonly slots: TreeSlotRegistry;
}

const RECURSION_SAFETY_FACTOR = 10;

class UnknownAgentError extends Error {
  override name = "UnknownAgentError";
}

/**
 * Every agent's loop, compiled once per graph (approval only with a pause seam); an agent whose
 * variants recurse gets a second loop for the last level, its recursive variants left out (#264).
 */
function agentLoops(deps: GraphDeps<string>, run: RunLimits): ReadonlyMap<string, AgentLoops> {
  const approval = seamApprovalOf(deps);
  const loopOf = (name: string, agent: AgentDefinition): AgentLoopGraph =>
    agentLoopGraph(
      {
        agent,
        bundle: deps.config.name,
        budgets: run.budgets,
        approval,
        judges: noJudges,
        ...loopPoliciesOf(deps, name, agent),
        observer: deps.observer,
      },
      settledSaverOf(deps.pause?.checkpointer, run.budgets),
    );
  const { recursion } = deps.graph.analysis;
  return new Map(
    [...agentDefinitions(deps)].map(([name, agent]) => {
      const branch = recursiveBranchOf(recursion, name, RecursionDecider.Agent);
      const own = { loop: loopOf(name, agent), files: answerReadingOf(deps, agent, run) };
      if (branch === undefined) return [name, own] as const;
      const answerTools = lastLevelAnswerTools(agent.answerTools, branch);
      return [name, { ...own, lastLevel: loopOf(name, { ...agent, answerTools }) }] as const;
    }),
  );
}

/** What a node's runner is made of: the agents' loops and the child workflows' graphs (#263). */
interface Parts {
  readonly loops: ReadonlyMap<string, AgentLoops>;
  readonly children: ReadonlyMap<string, ChildGraph>;
  readonly checkpointer?: BaseCheckpointSaver | undefined;
  /** The pass's budgets: a child's automatic undo writes its spend into them (#340). */
  readonly budgets: BudgetMeter;
}

function runnerOf(node: RuntimeNode, deps: GraphDeps<string>, parts: Parts): NodeRunner {
  switch (node.kind) {
    case ComponentKind.WorkflowStart:
      return startRunner();
    case ComponentKind.WorkflowFinish:
      return finishRunner(node);
    case ComponentKind.Action:
      return actionRunner(node, deps);
    case ComponentKind.Router: {
      if (isCodeRouterNode(node)) return codeRouterRunner(node, deps);
      const router = deps.routers.find((loaded) => loaded.name === node.id);
      if (router === undefined) throw new UnknownAgentError(`No router texts for ${node.id}`);
      return routerRunner(node, router, deps.routerFor(router), deps, parts.budgets);
    }
    case ComponentKind.Agent:
    case ComponentKind.Workflow:
      return subgraphRunnerOf(node, deps, parts);
    case ComponentKind.ExternalTask:
      return lazyQuestionRunner(node, deps, parts.budgets);
  }
}

/** The runner of a node that runs a graph of its own: an agent's loop, a child workflow (#263). */
function subgraphRunnerOf(node: RuntimeNode, deps: GraphDeps<string>, parts: Parts): NodeRunner {
  if (node.kind === ComponentKind.Agent) {
    const loops = parts.loops.get(node.id);
    if (loops === undefined) throw new UnknownAgentError(`Unknown agent: ${node.id}`);
    return agentRunner(node, loops, deps);
  }
  const child = parts.children.get(node.id);
  if (child === undefined) throw new UnknownAgentError(`Unknown child workflow: ${node.id}`);
  return childRunner(node, deps, child, parts);
}

/**
 * The compiled graph of every child workflow of the graph for this pass (#263 S37): each with its
 * own deps, on the parent's budgets and checkpointer; `chain` — the workflows above — stops a
 * workflow from containing an ancestor (a recursion is a node of the workflow itself, #264, #1287).
 */
function childGraphsOf(
  deps: GraphDeps<string>,
  run: PassLimits,
  checkpointer: BaseCheckpointSaver | undefined,
  chain: readonly Class[],
  self: OwnGraph,
): ReadonlyMap<string, ChildGraph> {
  const children = new Map<string, ChildGraph>();
  for (const node of deps.graph.nodes.values()) {
    if (node.kind !== ComponentKind.Workflow) continue;
    if (node.component === deps.graph.type) {
      children.set(node.id, recursiveChildOf(deps, self));
      continue;
    }
    const childDeps = deps.childDepsOf?.(node.component);
    if (childDeps === undefined || chain.includes(node.component))
      throw new ChildWorkflowUnavailableError(
        `${deps.config.name}: ${node.id} runs only inside its application (createApp / testWith), and never inside itself`,
      );
    const graph = compile(childDeps, run, checkpointer, [...chain, deps.graph.type]);
    children.set(node.id, {
      deps: childDeps,
      graph,
      workflow: workflowIdentityOf(childDeps, node.component),
      isRecursive: false,
    });
  }
  return children;
}

/** Where a run enters: a fork (#1621) at the visit it forks from, with the state rebuilt before it; any other at its start. */
const entryOf = ({ start, forkEntry }: ExecutionStateType): string =>
  forkEntry === "" ? start : forkEntry;

/** Where a node's visit goes: the node it chose, the end, or one `Send` per branch of its launch. */
function nextOf(state: ExecutionStateType): string | Send[] {
  if (state.next === LAUNCH_NEXT)
    return (state.launch?.branches ?? []).map(
      (branch) => new Send(branch.node, branchInputOf(state, branch)),
    );
  return state.next === "" ? END : state.next;
}

function compile(
  deps: GraphDeps<string>,
  run: PassLimits,
  checkpointer?: BaseCheckpointSaver,
  chain: readonly Class[] = [],
) {
  const self: OwnGraph = {};
  const parts: Parts = {
    loops: agentLoops(deps, run),
    children: childGraphsOf(deps, run, checkpointer, chain, self),
    ...{ checkpointer, budgets: run.budgets },
  };
  const { visitDeps, launchDeps } = nodeDepsOf(deps, run, checkpointer);
  const nodes = [...deps.graph.nodes.values()];
  // node ids are the components' names, known only at run time: `string`, not literal types
  const graph = new StateGraph<
    typeof ExecutionState.spec,
    ExecutionStateType,
    ExecutionStateUpdate,
    string
  >(ExecutionState);
  for (const node of nodes) {
    // an eval's replay may answer an agent's or a model router's visit from its cache (#863, decision 142)
    const runner = replayedRunner(runnerOf(node, deps, parts), { graph: deps.graph, node });
    const isBranch = deps.graph.branchNodes.has(node.id);
    const action = isBranch
      ? branchNode(node, runner, launchDeps)
      : visitNode(node, runner, visitDeps);
    graph.addNode(node.id, failureNoted(action), nodeOptionsOf(parts.children.get(node.id), deps));
  }
  for (const launch of deps.graph.launches)
    graph.addNode(launch.joinNodeId, failureNoted(joinNode(launch, launchDeps)));
  const ids = [...nodes.map((node) => node.id), ...deps.graph.launches.map((l) => l.joinNodeId)];
  graph.addConditionalEdges(START, entryOf, [...deps.graph.starts, ...ids]);
  for (const id of ids) graph.addConditionalEdges(id, nextOf, [...ids, END]);
  const recursionLimit = (deps.maxSteps + ids.length) * RECURSION_SAFETY_FACTOR;
  const compiled = graph.compile(checkpointer === undefined ? {} : { checkpointer });
  const own = compiled.withConfig({ recursionLimit });
  self.graph = own;
  return own;
}

/** The compiled execution graph of a workflow. */
export type ExecutionGraph = ReturnType<typeof compile>;

/** Builds the workflow's graph for one pass of an execution (its budgets, its tree's slots). */
export function executionGraphOf(deps: GraphDeps<string>, run: RunLimits): ExecutionGraph {
  const slots = new TreeSlotRegistry(
    deps.executionLimitsOf,
    deps.stepSlots,
    deps.stepEntries,
    deps.remoteChildren,
  );
  return compile(deps, { ...run, slots }, settledSaverOf(deps.pause?.checkpointer, run.budgets));
}
