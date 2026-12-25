import { underLease } from "./step-under-lease.js";
import { ComponentKind } from "./records.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import { extractRunContext } from "../../core/run-context.js";
import { maxConcurrencyUnder, type ExecutionLimitsOf } from "../decorators/workflow.js";
import type { SlotClaim, SubtreeCap, TreeSlotRegistry } from "./launch/launch-registry.js";
import type { QueueWatch, SlotHold } from "./launch/slot-queue.js";
import type { WorkflowDescriptor } from "../context/execution-context.js";
import {
  currentFrame,
  executionsFromRootOf,
  type ExecutionFacts,
  type FrameSpec,
} from "../context/frame.js";
import { tenantOfExecution, type RuntimeContexts } from "../context/runtime-contexts.js";
import { idempotencyKeyOf } from "../context/idempotency.js";
import type { RuntimeGraph, RuntimeNode } from "./graph-model.js";
import type { ExecutionStateType } from "./state.js";
import type { ComponentRecord } from "./records.js";
import { recordOfComponent } from "./workflow-keys.js";
import { inStepEntry } from "./step-entries.js";
import { meshFactsOf, rootMeshOf } from "./step-mesh.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import { frameTraceOf } from "../../tracing/frame-trace-of.js";

/** The workflow an execution runs, as the runtime knows it before the execution starts. */
export type WorkflowIdentity = Omit<WorkflowDescriptor, "startedVersion">;

/** The version the execution started on: kept in state from its first node, so a resume keeps it. */
export const startedVersionOf = (state: ExecutionStateType, workflow: WorkflowIdentity): string =>
  state.startedVersion === "" ? workflow.version : state.startedVersion;

/** The pass through `node` this visit is, from 1 — the counter `maxVisits` checks (#280 Q43). */
export const visitNumberOf = (node: RuntimeNode, state: ExecutionStateType): number =>
  (state.visits[node.id] ?? 0) + 1;

/** Which visit a frame is for: a node's own, or one branch of a launch (#273) — a copy or an item. */
export interface StepSite {
  readonly node: RuntimeNode;
  readonly visitNumber: number;
  /** `critic-agent#2` for a copy; the node's id otherwise. */
  readonly nodeId?: string;
  readonly copyNumber?: number;
  readonly itemIndex?: number;
}

/** What a step's frame is made with: its workflow, the context levels, its components' records. */
export interface StepFrameDeps {
  /** The workflow, for the step's `ExecutionContext` (#280). */
  readonly workflow: WorkflowIdentity;
  /** The application's context levels (#261), for the step's tenant. */
  readonly contexts: RuntimeContexts;
  /** Every component's record with its join keys (#268 S93), by `name`. */
  readonly components: ReadonlyMap<string, ComponentRecord>;
  /** The execution's observers, masked by its workflow's policies (`reportFrameEvent`). */
  readonly observer?: ExecutionObserverManager;
}

/**
 * The frame of one visit of `node` (#280): the execution's flat fields from its run, its tenant and
 * its own fields from the state (#261: the values it started with, also after a resume), the step —
 * its component, node id, visit number (the one `maxVisits` counts) and its idempotency key. A
 * resume runs the visit again with the same state, so the same number and key.
 */
export function stepFrameOf(
  node: RuntimeNode,
  state: ExecutionStateType,
  config: RunnableConfig | undefined,
  deps: StepFrameDeps,
): FrameSpec {
  const site = { node, visitNumber: visitNumberOf(node, state) };
  return stepFrameAt(site, state, config, deps);
}

/** The frame of a visit at `site`: a branch's has its copy id, copy number and item (#273). */
export function stepFrameAt(
  site: StepSite,
  state: ExecutionStateType,
  config: RunnableConfig | undefined,
  { workflow, contexts, components, observer }: StepFrameDeps,
): FrameSpec {
  const { run } = extractRunContext(config, state.runId);
  const executionId: string = run.runId;
  const { node, visitNumber, itemIndex } = site;
  const nodeId = site.nodeId ?? node.id;
  const record = recordOfComponent(components, node.id, node.kind);
  const step = {
    component: Object.freeze({ type: node.component, ...record }),
    nodeId,
    visitNumber,
    idempotencyKey: idempotencyKeyOf({ executionId, nodeId, visitNumber, itemIndex }),
    callId: undefined,
    itemIndex,
    copyNumber: site.copyNumber ?? 1,
    toolLoopIteration: undefined,
    validationAttempts: 0,
  };
  return {
    execution: Object.freeze({
      executionId,
      threadId: run.threadId,
      ownerId: run.ownerId,
      signal: run.signal,
      workflow: Object.freeze({ ...workflow, startedVersion: startedVersionOf(state, workflow) }),
      tenant: tenantOfExecution(contexts, state.contexts.tenant),
      values: state.contexts.execution,
      // where its request came from and its deadline (#398 PR 2): its contexts', a child's its root's
      ...meshFactsOf(state.contexts),
      // the lease its steps run under (#471): the root's, or an AnyWorker child's own
      ...(run.lease === undefined ? {} : { lease: run.lease }),
      observability: run.observability,
      ...(observer === undefined ? {} : { observer }),
      ...(run.tracing === undefined ? {} : { tracing: run.tracing }),
      correlationKey: state.piiKey ?? run.correlationKey,
      fingerprintKeys: run.fingerprintKeys,
      // a child execution (#263): its parent's execution and launching step, its item; a root: the
      // call chain its mesh calls carry (#398)
      ...(run.tree === undefined
        ? { mesh: rootMeshOf(contexts, state, executionId) }
        : { parent: run.tree.parent, itemIndex: run.tree.itemIndex }),
    }),
    step: Object.freeze(step),
    trace: frameTraceOf(config, run.trace, step.idempotencyKey),
  };
}

/** The node id of the step running now: `critic-agent#2` for a copy of a launch (#273), else the node's. */
export const stepNodeIdOf = (node: RuntimeNode): string => {
  const frame = currentFrame();
  return frame === undefined || frame.isClosed() ? node.id : frame.step.nodeId;
};

/**
 * A step's claim on its tree's slots (#264 S27): a step that works — an agent, a router, an action,
 * a branch of a launch too — of any execution of the tree takes one; a start and a finish only mark
 * where an execution begins and ends, and a child workflow's node waits for its child (the child's
 * own steps take theirs). The claim names the execution, its depth, whether it closes a branch (its
 * step comes right after its child, or its children's join) and the subtrees whose own, smaller cap
 * it counts in.
 */

/** Whether a visit of the node works in a slot of its tree. */
const takesSlot = (node: RuntimeNode): boolean =>
  node.kind === ComponentKind.Agent ||
  node.kind === ComponentKind.Router ||
  node.kind === ComponentKind.Action;

/** The subtrees below the root whose own cap is smaller than every cap around them. */
function subtreesOf(
  line: readonly ExecutionFacts[],
  treeCap: number,
  limitsOf: ExecutionLimitsOf,
): readonly SubtreeCap[] {
  const subtrees: SubtreeCap[] = [];
  let enclosing = treeCap;
  // Stryker disable next-line MethodExpression: the root's own cap is the tree's (`enclosing`), never below it: it is passed over whether or not it is sliced off
  for (const member of line.slice(1)) {
    const own = limitsOf(member.workflow.type).maxConcurrency;
    if (own === undefined || own >= enclosing) continue;
    subtrees.push({ executionId: member.executionId, maxConcurrentExecutions: own });
    enclosing = own;
  }
  return subtrees;
}

/** Whether the step comes right after its execution's child, or its children's join. */
function closesBranch(graph: RuntimeGraph, state: ExecutionStateType): boolean {
  const previous = state.path.at(-1);
  return previous !== undefined && graph.nodes.get(previous)?.kind === ComponentKind.Workflow;
}

/** Where a step takes its tree slot: its frame (its running body's entry, #367) and its place. */
export interface TreeSlotSite extends FrameSpec {
  readonly slots: TreeSlotRegistry | undefined;
  readonly graph: RuntimeGraph;
  readonly node: RuntimeNode;
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
  /** A quorum's deadline, told when the step waits (#279). */
  readonly watch?: QueueWatch;
}

/** A step's claim, the root of its tree and the tree's cap. */
interface TreeClaim {
  readonly root: ExecutionFacts;
  readonly cap: number;
  readonly claim: SlotClaim;
}

/** The step's claim and the tree it is on. */
function claimAt(site: TreeSlotSite, limitsOf: ExecutionLimitsOf): TreeClaim {
  const line = executionsFromRootOf(site.execution);
  const root = line[0] ?? site.execution;
  const cap = maxConcurrencyUnder(limitsOf, root.workflow.type);
  const claim: SlotClaim = {
    executionId: site.execution.executionId,
    depth: line.length,
    closesBranch: closesBranch(site.graph, site.state),
    subtrees: subtreesOf(line, cap, limitsOf),
  };
  return { root, cap, claim };
}

/** A wait the execution's signal ended (a cancel, its launch's `FailFast`, the instance's stop). */
const cancelledWaiting = (what: string): ExecutionCancelledError =>
  new ExecutionCancelledError({ message: `the execution was cancelled waiting for ${what}` });

/**
 * The step's slots: its tree's (#264), then — when the application caps them — one of its
 * instance's (#332), with the same claim; a quorum's deadline excludes both waits (#279).
 */
async function takeSlots(site: TreeSlotSite, slots: TreeSlotRegistry): Promise<SlotHold> {
  const { root, cap, claim } = claimAt(site, slots.limitsOf);
  const { clock } = extractRunContext(site.config, site.state.runId);
  const { signal } = site.execution;
  const tree = await slots.slotsOf(root, cap, clock).take(claim, signal, site.watch);
  if (tree === undefined) throw cancelledWaiting("a tree slot");
  if (slots.instance === undefined) return tree;
  // the slot is its lease's (#767): a claimed child at work is counted once by its worker
  const step = await slots.instance.take(claim, signal, site.watch, site.execution.lease?.scopeKey);
  if (step !== undefined) {
    return {
      release: (): void => {
        step.release();
        tree.release();
      },
    };
  }
  tree.release();
  throw cancelledWaiting("a step slot of the instance");
}

/**
 * The slot of the step's process (#332), asked for once the lease is entered: only a step at work asks for it, and keeps it. What was
 * found while the step waited holds for it (#1616): a cancel, an erased tree or a lost lease ends the wait, and an `AfterStep` stop or
 * pause, which refuses the steps that enter, refuses this one too.
 */
async function slotOfProcess({ execution, slots, watch }: TreeSlotSite): Promise<void> {
  if ((await slots?.instance?.granted?.(execution.signal, watch)) === false)
    throw cancelledWaiting("a step slot of the instance");
  const stopped = execution.lease?.stoppedAfterStep;
  if (stopped !== undefined) throw stopped;
}

/**
 * Runs one step's `work` in a slot of its tree and of its instance: waits in the queue while either
 * is at its cap, releases both when the work ends, fails or pauses. A wait the execution's signal
 * ends (a cancel, its launch's `FailFast` abort) throws `ExecutionCancelledError`, the work never run.
 */
export async function inTreeSlot<TResult>(
  site: TreeSlotSite,
  work: () => Promise<TResult>,
): Promise<TResult> {
  // a question works in no slot, and asks somebody: a paused or stopped tree asks nothing new either (#1859)
  if (!takesSlot(site.node))
    return site.node.kind === ComponentKind.ExternalTask
      ? underLease(site.execution.lease, work)
      : work();
  // the step's work is an entry of the instance's running steps until its body returned (#367)
  const body = (): Promise<TResult> =>
    underLease(site.execution.lease, async () => {
      await slotOfProcess(site);
      return inStepEntry(site.slots?.steps, site, work);
    });
  if (site.slots === undefined) return body();
  const hold = await takeSlots(site, site.slots);
  try {
    return await body();
  } finally {
    hold.release();
  }
}
