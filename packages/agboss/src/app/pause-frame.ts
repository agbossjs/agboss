import { parseTraceparent } from "../tracing/w3c-trace-context.js";
import type { FrameTrace } from "../flow/context/frame-trace.js";
import { joinKeysOf, nodeRecordIn, workflowIdentityOf } from "../flow/runtime/workflow-keys.js";
import {
  openedExecutionOf,
  type LaunchedLevel,
} from "../flow/runtime/compensation/launching-step.js";
import type { EntryLaunch } from "../flow/compensation.js";
import type { StepDescriptor, WorkflowDescriptor } from "../flow/context/execution-context.js";
import type { ExecutionFacts, FrameSpec } from "../flow/context/frame.js";
import { idempotencyKeyOf } from "../flow/context/idempotency.js";
import { contextsOutsideExecution, tenantOfExecution } from "../flow/context/runtime-contexts.js";
import { DEFAULT_TENANT, type ExecutionContextValues } from "../flow/context/context-values.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import type { GraphDeps } from "../graph/deps.js";
import { ownDepsOf } from "./own-deps.js";
import { callIdOfPause, type PauseRecord } from "../infrastructure/pause-record.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AppDeps } from "./app-deps.js";

/**
 * The frame of a pause's execution and waiting step, rebuilt outside its step: what a free-text
 * reply is read in (#267 PR 3) and what a channel's or a listener's notice hook runs in (#940) — its tenant, its
 * fields, its owner, its step. Loaded with the modules that use it, never by the root import.
 */

/** What a pause's frame is made of beside the pause: the tree's contexts, owner and version. */
export interface PauseTree {
  readonly contexts: ExecutionContextValues;
  readonly ownerId: string | undefined;
  /** The version the execution that started it ran on. */
  readonly startedVersion: string;
}

/** The tree's state as its root's last checkpoint keeps it (empty before its first one). */
export type TreeState = Partial<ExecutionStateType>;

/** The root's state read from its checkpoint (its contexts, budgets, PII tokens). */
export async function treeStateOf(
  deps: AppDeps,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<TreeState> {
  const snapshot = await readingGraphOf(deps).getState(
    runConfig(tree.rootExecutionId, tree.tenantId),
  );
  // LangGraph boundary: a checkpoint's values are the flow's own state
  return snapshot.values as TreeState;
}

/** The execution's contexts as its state keeps them (the tenant alone before its first step). */
export const contextsOf = (state: TreeState, tenantId: string): ExecutionContextValues =>
  state.contexts ?? { tenant: { ...DEFAULT_TENANT, tenantId }, execution: {} };

/** The tree a pause's frame is made from, read from its checkpoint and its thread's owner. */
export async function pauseTreeOf(
  deps: AppDeps,
  pause: PauseRecord,
  state: TreeState,
): Promise<PauseTree> {
  const owner = await deps.turns.threadOwner(deps.config.name, pause.tenantId, pause.threadId);
  return {
    contexts: contextsOf(state, pause.tenantId),
    ownerId: owner?.owner,
    startedVersion: state.startedVersion ?? "",
  };
}

/** A workflow as the frame of its execution names it, with the version the execution started on. */
const startedAs = (own: GraphDeps<string>, startedVersion = ""): WorkflowDescriptor => {
  const identity = workflowIdentityOf(own);
  return Object.freeze({
    ...identity,
    startedVersion: startedVersion === "" ? identity.version : startedVersion,
  });
};

/** A launching step's key (`branchKeyOf`); a node's name never starts with a digit, an execution's id may hold a `:`. */
const LAUNCH_KEY = /^(.+):([^:\d][^:]*):(\d+)(?::(\d+))?$/;

/** The steps that launched the pause's execution, from the root's down, as its record keeps them (#337). */
function launchesOf(pause: PauseRecord): readonly EntryLaunch[] {
  const { rootExecutionId, executionId, branchKeys = [] } = pause;
  if (executionId === rootExecutionId) return [];
  // the last key is the waiting step's own
  const keys = branchKeys.slice(0, -1);
  const launches = keys.flatMap((key): readonly EntryLaunch[] => {
    const [, launcher, nodeId, visit, item] = LAUNCH_KEY.exec(key) ?? [];
    if (launcher === undefined || nodeId === undefined) return [];
    const launch = { executionId: launcher, nodeId, visitNumber: Number(visit) };
    return [item === undefined ? launch : { ...launch, itemIndex: Number(item) }];
  });
  // one that cannot be read would hang the executions after it under the wrong step
  const isWhole = launches.length === keys.length && launches[0]?.executionId === rootExecutionId;
  if (isWhole) return launches;
  // a record without them: right under the root, the tree is the right one
  return [{ executionId: rootExecutionId, nodeId: "", visitNumber: 1 }];
}

/**
 * The execution of a pause under its parents up to `root`, each in the workflow its launching step names. A parent whose
 * launching step a deploy removed keeps its id and its place, and is shown with the paused execution's workflow.
 */
function executionOf(
  deps: GraphDeps<string>,
  pause: PauseRecord,
  root: ExecutionFacts,
): ExecutionFacts {
  const launchedBy = launchesOf(pause);
  let launcher = deps;
  const levels = launchedBy.map(({ nodeId }, index): LaunchedLevel => {
    const { graph } = launcher;
    const { components } = joinKeysOf(launcher);
    const node = index === launchedBy.length - 1 ? undefined : graph.nodes.get(nodeId);
    const child = node === undefined ? undefined : launcher.childDepsOf?.(node.component);
    launcher = child ?? ownDepsOf(deps, pause.workflow);
    return { launcher: { components, graph }, workflow: startedAs(launcher) };
  });
  return openedExecutionOf(root, levels, { executionId: pause.executionId, launchedBy });
}

/** The waiting step of a pause: its agent (or question, #659), node, visit, item, copy and tool call. */
function pauseStepOf(pause: PauseRecord, own: GraphDeps<string>): StepDescriptor {
  const { executionId, nodeId, visitNumber, itemIndex } = pause;
  const callId = callIdOfPause(pause);
  const type = own.graph.nodes.get(pause.step)?.component ?? own.graph.type;
  return Object.freeze({
    component: { type, ...nodeRecordIn(own, pause.step) },
    nodeId,
    visitNumber,
    idempotencyKey: idempotencyKeyOf({ executionId, nodeId, visitNumber, itemIndex, callId }),
    callId,
    itemIndex,
    copyNumber: pause.copyNumber,
    toolLoopIteration: pause.toolLoopIteration,
    validationAttempts: pause.validationAttempts ?? 0,
  });
}

/** The frame of a pause's execution (tenant, fields, owner, parents) and waiting step; `signal` its own. */
export function pauseFrameOf(
  deps: GraphDeps<string> & Pick<AppDeps, "tracing">,
  pause: PauseRecord,
  tree: PauseTree,
  signal: AbortSignal = new AbortController().signal,
): FrameSpec {
  const workflow = startedAs(deps, tree.startedVersion);
  const contexts = deps.contexts ?? contextsOutsideExecution(workflow);
  const { tenant, execution } = tree.contexts;
  const root: ExecutionFacts = Object.freeze({
    executionId: pause.rootExecutionId,
    threadId: pause.threadId,
    ownerId: tree.ownerId,
    signal,
    workflow,
    tenant: tenantOfExecution(contexts, tenant),
    values: execution,
    // what a poll, a notice or a send made at pause time makes its spans with (#1611)
    ...(deps.tracing?.emitter === undefined ? {} : { tracing: deps.tracing.emitter }),
  });
  return {
    execution: executionOf(deps, pause, root),
    step: pauseStepOf(pause, ownDepsOf(deps, pause.workflow)),
    // under the span of the step that paused: the spans these calls make nest there
    ...pauseTraceOf(pause),
  };
}

/** The trace the pausing step was in, as a frame's (#1611); none for a pause that kept no valid `traceparent`. */
function pauseTraceOf(pause: PauseRecord): { readonly trace?: FrameTrace } {
  const parsed = parseTraceparent(pause.traceparent);
  return parsed === undefined
    ? {}
    : {
        trace: { traceId: parsed.traceId, spanId: parsed.spanId, traceFlags: parsed.traceFlags },
      };
}
