import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { UsageRecord } from "../../finops/usage.js";
import { runInFrame, type FrameSpec } from "../context/frame.js";
import type { NodeOutcome, NodeRunner } from "./node-runner.js";
import type { RuntimeNode } from "./graph-model.js";
import { suppliedInputsOf } from "./missing-input-pause.js";
import type { ExecutionStateType } from "./state.js";
import type { VisitDeps } from "./visit.js";

/** What a visit does with the answers of the ask for its node's missing inputs (#1571): its state, its spend, its scope. */

/** A visit with what people supplied for the inputs its node lacked: the state its step reads, and what reading their replies cost. */
export interface AskedVisit {
  state: ExecutionStateType;
  usage: readonly UsageRecord[];
}

/** A visit nobody was asked for yet: its own state, no spend; `askedRun` replaces it once the ask is over. */
export const notAsked = (state: ExecutionStateType): AskedVisit => ({ state, usage: [] });

/** Asks for the inputs the visit's node lacks (if any) and gives the state its step runs on: the scope with the answers in it. */
export async function askedVisitOf(
  deps: Pick<VisitDeps, "graph" | "missingInput" | "limits">,
  node: RuntimeNode,
  state: ExecutionStateType,
  config: RunnableConfig | undefined,
  frame: FrameSpec,
): Promise<AskedVisit> {
  const supplied = await suppliedInputsOf({
    graph: deps.graph,
    node,
    state,
    frame,
    ask: deps.missingInput,
    budgets: deps.limits.budgets,
    signal: config?.signal,
  });
  const isSupplied = Object.keys(supplied.scope).length > 0;
  return {
    state: isSupplied ? { ...state, scope: { ...state.scope, ...supplied.scope } } : state,
    usage: supplied.usage,
  };
}

/** The visit's outcome with what reading the answers cost added to its spend. */
export const withAskedUsage = <T extends { readonly usage: readonly UsageRecord[] }>(
  outcome: T,
  asked: AskedVisit,
): T =>
  asked.usage.length === 0 ? outcome : { ...outcome, usage: [...outcome.usage, ...asked.usage] };

/**
 * The visit's update with the supplied values kept: the scope replaces, so a visit that writes nothing itself still
 * puts what people answered into the checkpointed scope.
 */
export const keptScope = <T extends { readonly scope?: unknown }>(
  update: T,
  state: ExecutionStateType,
  effective: ExecutionStateType,
): T =>
  effective === state || update.scope !== undefined
    ? update
    : { ...update, scope: effective.scope };

/**
 * The visit's step run on the state its node's missing inputs were asked into (#1571): what was missing is asked of
 * people first, in the step's frame, and the step reads its input from the scope with the answers — or the tree is held
 * before it (#1458). `asked` keeps the state and the spend for the rest of the visit.
 */
export async function askedRun(
  site: {
    readonly runner: NodeRunner;
    readonly deps: Pick<VisitDeps, "graph" | "missingInput" | "limits">;
    readonly node: RuntimeNode;
    readonly state: ExecutionStateType;
    readonly config: RunnableConfig | undefined;
    readonly frame: FrameSpec;
    /** Runs the step in the visit's frame with its span bound (#1611); the ask is no step of the trace. */
    readonly bound: <T>(frame: FrameSpec, work: () => Promise<T>) => Promise<T>;
  },
  asked: AskedVisit,
): Promise<NodeOutcome> {
  const { runner, deps, node, state, config, frame, bound } = site;
  Object.assign(
    asked,
    await runInFrame(frame, () => askedVisitOf(deps, node, state, config, frame)),
  );
  return bound(frame, () => runner(asked.state, config));
}
