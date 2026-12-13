import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { canonicalDigest } from "../../trust/canonical.js";
import { currentFrame, executionsFromRootOf, type FrameSpec } from "../context/frame.js";
import { isCodeRouterNode, type RuntimeGraph, type RuntimeNode } from "./graph-model.js";
import { readerMemoryOf } from "./history.js";
import type { RuntimeLaunch } from "./launch/runtime-launch.js";
import type { NodeOutcome, NodeRunner } from "./node-runner.js";
import { ComponentKind } from "./records.js";
import { readInput } from "./scope.js";
import type { ExecutionStateType } from "./state.js";

/**
 * The seam of an eval's step replay (#863, decision 142): a visit of an `@Agent` or a model `@Router` may be answered from
 * `.agboss/eval-cache/` instead of run — its whole `NodeOutcome`, which is what the checkpoint already keeps of a step as plain
 * JSON. Only `eval run --replay-unchanged` hands the run a hook (`configurable[STEP_REPLAY_KEY]`); without one the runner is
 * called as it is, with no more than the read of one property. Nothing here knows a cache: the hook decides, and a node that
 * costs nothing (a start, a finish, an action, a code router, a pause, a child workflow) is never asked.
 */

/** Where a run's hook is kept in LangGraph's `configurable`. */
export const STEP_REPLAY_KEY = "agbossStepReplay";

/** Where in an execution a step ran, and what it read. */
export interface StepReplayAt {
  /** The node's component name. */
  readonly node: string;
  /** The node as the path names it: `critic-agent#2` for a copy. */
  readonly nodeId: string;
  readonly visitNumber: number;
  readonly copyNumber: number;
  readonly itemIndex: number | null;
  /** The quorum group (or the plain quorum) the branch belongs to; none outside a quorum. */
  readonly quorumGroup: string | null;
  /** The digest of everything the step reads; `null`: it has none (a value the canonical form cannot say), the step is live. */
  readonly stepInputDigest: string | null;
}

/** What an eval hands a run to answer its steps from a cache. */
export interface StepReplay {
  /**
   * The outcome of the step: a recorded one with `isReplayed` and no spend, or `live()`'s. A step that threw (an error, a
   * pause) is thrown as it is.
   */
  readonly run: (at: StepReplayAt, live: () => Promise<NodeOutcome>) => Promise<NodeOutcome>;
}

const isHook = (value: unknown): value is StepReplay =>
  typeof value === "object" && value !== null && "run" in value && typeof value.run === "function";

/** The run's hook, when an eval gave it one. */
export function stepReplayOf(config: RunnableConfig | undefined): StepReplay | undefined {
  const hook: unknown = config?.configurable?.[STEP_REPLAY_KEY];
  return isHook(hook) ? hook : undefined;
}

/** Whether a node's visit costs a model: an agent, a router a model decides. Nothing else is ever replayed. */
export const isReplayableNode = (node: Pick<RuntimeNode, "kind" | "declaration">): boolean =>
  node.kind === ComponentKind.Agent ||
  (node.kind === ComponentKind.Router && !isCodeRouterNode(node));

/**
 * The quorum group of a branch: `group:<positions>` of the `.onGroup(…)`s that list its node, `quorum` for a plain quorum,
 * none for a launch without one.
 */
export function quorumGroupOf(launch: RuntimeLaunch | undefined, node: string): string | null {
  if (launch === undefined) return null;
  if (launch.groups.length > 0) {
    const at = launch.groups.flatMap((group, index) =>
      group.targets.includes(node) ? [String(index)] : [],
    );
    return `group:${at.join(",")}`;
  }
  return launch.quorum === undefined ? null : "quorum";
}

/**
 * Everything the step reads, as one digest: its input slots (the earlier versions of a `historyOf` field among them), the
 * turns and summaries its reader remembers, the transcriptions of its files, the PII tokens, and the tenant and execution
 * contexts. The item and the copy are in the key beside it. A change of any of them — an upstream node's output above all —
 * is another digest, so the steps below it are run again. `null` for a value with no canonical form.
 */
export function stepInputDigestOf(
  site: { readonly graph: RuntimeGraph; readonly node: RuntimeNode; readonly frame: FrameSpec },
  state: ExecutionStateType,
): string | null {
  const { graph, node, frame } = site;
  try {
    // as JSON keeps it: a DTO instance is its fields — what the checkpoint of the step holds
    const plain: unknown = JSON.parse(
      JSON.stringify({
        node: node.id,
        input: readInput(graph, node, state),
        memory: readerMemoryOf(state, node.id),
        fileTranscripts: state.fileTranscripts,
        piiTokens: state.piiTokens,
        tenant: state.contexts.tenant,
        execution: state.contexts.execution,
        // a child workflow's step is not its parent's, nor another item's: the line of executions it runs in
        place: executionsFromRootOf(frame.execution).map((one) => ({
          workflow: one.workflow.name,
          item: one.itemIndex ?? null,
          launchedBy:
            one.parent === undefined ? null : [one.parent.step.nodeId, one.parent.step.visitNumber],
        })),
      }),
    );
    return canonicalDigest(plain);
  } catch (error) {
    // JSON could not write what the step read (a cycle, a bigint): it has no digest. Anything else is not hidden.
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** The node of a visit and the graph it is in. */
export interface StepReplaySite {
  readonly graph: RuntimeGraph;
  readonly node: RuntimeNode;
}

/** The launch a branch belongs to, from the state it runs on; none for a visit of the main path. */
const launchOf = (site: StepReplaySite, state: ExecutionStateType): RuntimeLaunch | undefined =>
  site.graph.branchNodes.has(site.node.id)
    ? site.graph.launches.find((candidate) => candidate.key === state.launch?.key)
    : undefined;

/**
 * The runner of a visit — a main-path node's (`visitNode`) or a launch's branch (`branchNode`) alike, both given the runner
 * `build.ts` makes — asked of the run's hook first when there is one. It is called inside the step's frame: the visit, copy and
 * item are the frame's.
 */
export function replayedRunner(runner: NodeRunner, site: StepReplaySite): NodeRunner {
  const { graph, node } = site;
  if (!isReplayableNode(node)) return runner;
  return async (state, config) => {
    const hook = stepReplayOf(config);
    const frame = currentFrame();
    if (hook === undefined || frame === undefined) return runner(state, config);
    const { step } = frame;
    const at: StepReplayAt = {
      node: node.id,
      nodeId: step.nodeId,
      visitNumber: step.visitNumber,
      copyNumber: step.copyNumber,
      itemIndex: step.itemIndex ?? null,
      quorumGroup: quorumGroupOf(launchOf(site, state), node.id),
      stepInputDigest: stepInputDigestOf({ graph, node, frame }, state),
    };
    return hook.run(at, () => runner(state, config));
  };
}
