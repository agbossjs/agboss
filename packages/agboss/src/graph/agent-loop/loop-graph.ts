import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import { END, START, StateGraph } from "../../langchain-adapter/graph.js";
import { makeAnswerNode } from "./answer-node.js";
import { makeJudgeNode } from "./judge-node.js";
import { makeApprovalNode } from "./approval-node.js";
import { makeBoundaryNode, routeToActions } from "./boundary.js";
import { makeCollectNode } from "./collect-node.js";
import { callsOf, invalidCallsOf, isAnswerCall, type AgentLoopDeps } from "./deps.js";
import { makeInputNode } from "./input-node.js";
import { makeModelNode } from "./model-node.js";
import { makePrepareNode } from "./prepare-node.js";
import { makeReplyNode } from "./reply-node.js";
import {
  AgentLoopState,
  LOOP_NODE,
  loopProgressOf,
  type AgentLoopStateType,
  type AgentLoopUpdate,
  type ToolTask,
} from "./state.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { inLoopFrame } from "../../flow/context/frame.js";
import type { AsyncNode } from "../types.js";
import { makeToolNode } from "./tools-node.js";
import { carryingLoopRecords as carrying } from "./loop-records.js";
import { lazyLoad } from "../../infrastructure/clock.js";

/**
 * After a model turn: an answer tool → the answer; other tool calls (read or not) → the boundary;
 * none → the reply; no move (an invalid answer — a token nobody gave it, #120) → the model again.
 */
export const afterModel =
  (deps: AgentLoopDeps) =>
  (state: AgentLoopStateType): string => {
    if (state.move === null) return LOOP_NODE.model;
    // a call whose arguments are no JSON is a call too (#395): never an empty reply
    const calls = [...callsOf(state.move), ...invalidCallsOf(state.move)];
    if (calls.length === 0) return LOOP_NODE.reply;
    return calls.some((call) => isAnswerCall(deps.agent, call))
      ? LOOP_NODE.answer
      : LOOP_NODE.boundary;
  };

/** After the reply or the answer node: judged when it answered, else the model tries again. */
const afterAnswer = (state: AgentLoopStateType): string =>
  state.reply === null ? LOOP_NODE.model : LOOP_NODE.judge;

const ACTIONS = [LOOP_NODE.prepare, LOOP_NODE.approval, LOOP_NODE.tool, LOOP_NODE.collect];

/**
 * A loop node run in a frame with the loop's progress (#268 S93): the model call it makes (`next`
 * 1) or the move it works on (`next` 0) — what its events and its `ExecutionContext` read.
 */
const inLoopFrameOf =
  (node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>, next: number) =>
  (state: AgentLoopStateType, config?: RunnableConfig): Promise<AgentLoopUpdate> =>
    inLoopFrame(loopProgressOf(state, next), () => node(state, config));

/** The delivery of each boundary an operator's directive is read at (#1529). */
const STEERED = {
  model: "steeredModelCall",
  reply: "steeredReplyCall",
  answer: "steeredAnswerCall",
} as const;

/**
 * A boundary node with an operator's directive read at it (#1529, `steer-delivery.ts`): the module is loaded
 * only for a tree that may be steered — a unit runner's agent runs the node as it is.
 */
function steered(
  node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>,
  deps: AgentLoopDeps,
  boundary: keyof typeof STEERED,
): AsyncNode<AgentLoopStateType, AgentLoopUpdate> {
  const { steering } = deps;
  if (steering === undefined) return node;
  return async (state, config) => {
    const delivery = await lazyLoad(import("./steer-delivery.js"));
    return delivery[STEERED[boundary]](node, state, config, { ...deps, steering });
  };
}

function createLoopGraph(deps: AgentLoopDeps, checkpointer: BaseCheckpointSaver | undefined) {
  return new StateGraph(AgentLoopState)
    .addNode(LOOP_NODE.input, carrying(makeInputNode(deps)))
    .addNode(
      LOOP_NODE.model,
      inLoopFrameOf(carrying(steered(makeModelNode(deps), deps, "model")), 1),
    )
    .addNode(LOOP_NODE.boundary, carrying(makeBoundaryNode(deps)))
    .addNode(LOOP_NODE.prepare, inLoopFrameOf(carrying(makePrepareNode(deps)), 0))
    .addNode(LOOP_NODE.approval, inLoopFrameOf(carrying(makeApprovalNode(deps)), 0))
    .addNode<typeof LOOP_NODE.tool, ToolTask>(LOOP_NODE.tool, makeToolNode(deps))
    .addNode(LOOP_NODE.collect, carrying(makeCollectNode(deps)))
    .addNode(LOOP_NODE.reply, carrying(steered(makeReplyNode(deps), deps, "reply")))
    .addNode(LOOP_NODE.answer, carrying(steered(makeAnswerNode(deps), deps, "answer")))
    .addNode(LOOP_NODE.judge, carrying(makeJudgeNode(deps)))
    .addEdge(START, LOOP_NODE.input)
    .addEdge(LOOP_NODE.input, LOOP_NODE.model)
    .addConditionalEdges(LOOP_NODE.model, afterModel(deps), [
      LOOP_NODE.model,
      LOOP_NODE.boundary,
      LOOP_NODE.reply,
      LOOP_NODE.answer,
    ])
    .addConditionalEdges(LOOP_NODE.boundary, routeToActions(deps), ACTIONS)
    .addConditionalEdges(LOOP_NODE.prepare, routeToActions(deps), ACTIONS)
    .addConditionalEdges(LOOP_NODE.approval, routeToActions(deps), ACTIONS)
    .addEdge(LOOP_NODE.tool, LOOP_NODE.collect)
    .addEdge(LOOP_NODE.collect, LOOP_NODE.model)
    .addConditionalEdges(LOOP_NODE.reply, afterAnswer, [LOOP_NODE.model, LOOP_NODE.judge])
    .addConditionalEdges(LOOP_NODE.answer, afterAnswer, [LOOP_NODE.model, LOOP_NODE.judge])
    .addConditionalEdges(
      LOOP_NODE.judge,
      (state) => (state.reply === null ? LOOP_NODE.model : END),
      [LOOP_NODE.model, END],
    )
    .compile(checkpointer === undefined ? {} : { checkpointer });
}

/** An agent's loop, compiled. */
export type AgentLoopGraph = ReturnType<typeof createLoopGraph>;

/**
 * One agent's own loop as a compiled subgraph: input → model → boundary → prepare → (approval ⟲) → tool × N
 * (`Send`) → collect → model … → reply or answer → judge. Added inside one node of the workflow
 * graph, it checkpoints through the run's checkpointer (a checkpointer given here makes it a graph
 * of its own, as in tests). A node that fails carries the loop's records to where the failure is
 * recorded (#395 S6).
 */
export function agentLoopGraph(
  deps: AgentLoopDeps,
  checkpointer?: BaseCheckpointSaver,
): AgentLoopGraph {
  return createLoopGraph(deps, checkpointer);
}
