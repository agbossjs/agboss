import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import type { RunContext } from "../../../core/run-context.js";
import type { GraphDeps } from "../../../graph/deps.js";
import { currentDryRunScope } from "../../../app/dry-run-scope.js";
import { isQueued, type ChildPlacement } from "../../child-placement.js";
import { rootFactsOf, type Frame } from "../../context/frame.js";
import type { EndedChild } from "../child-exit.js";
import type { ChildEntered } from "../child-identity.js";
import { canHoldEntries } from "../compensation/held-entries.js";
import type { RuntimeNode } from "../graph-model.js";
import type { ExecutionStateType } from "../state.js";
import { parentRecordOf, type ChildInitialState } from "./remote-child-run.js";
import type { AgbossSpanLink } from "../../../tracing/trace-origin.js";
import { formatTraceparent } from "../../../tracing/w3c-trace-context.js";
import type { RemoteChildSite, WaitBound } from "./remote-child.js";

/** What a child on any instance is queued with (#333 PR 2); `undefined` for one on this instance. */
export interface RemoteEntry {
  /** The parent's state as its node launches the child. */
  readonly state: Pick<ExecutionStateType, "usage" | "path">;
  readonly frame: Frame;
  readonly entered: ChildEntered;
  readonly run: RunContext;
  readonly initial: ChildInitialState;
  readonly ended: EndedChild;
  /** The child as its parent's node runs it. */
  readonly child: { readonly deps: GraphDeps<string>; readonly isRecursive: boolean };
  readonly checkpointer: BaseCheckpointSaver | undefined;
}

/** The `pause-resume` links the launching pass was given (#1611): where a continued child's trace links to its pause. */
const pauseLinksOf = (run: RunContext): { readonly pauseLinks?: readonly AgbossSpanLink[] } => {
  const links = (run.trace?.origin?.links ?? []).filter((link) => link.kind === "pause-resume");
  return links.length === 0 ? {} : { pauseLinks: links };
};

/** The launching step's span: the worker continues its trace (#1611). */
const traceContextOf = ({ trace }: Frame): Pick<RemoteChildSite["run"], "traceContext"> =>
  trace === undefined
    ? {}
    : {
        traceContext: { traceparent: formatTraceparent(trace), tracestate: trace.tracestate },
      };

/** The execution's deadline as the bound of the wait (#1897), when it has one. */
function boundOf(node: RuntimeNode, { state, frame }: RemoteEntry): { readonly bound?: WaitBound } {
  const { deadline } = frame.execution;
  if (deadline === undefined) return {};
  return { bound: { deadline, path: [...state.path, node.id], usage: state.usage } };
}

/**
 * Whether a child of this placement is queued. In a dry run none is (#1865): a worker claims from the application's queue and runs
 * in its own context, so it would never see the run's overlay of the stores, and would write for real. The child runs in the
 * parent's process, inside the dry run, and so do its own children.
 */
const isQueuedNow = (placement: ChildPlacement): boolean =>
  isQueued(placement) && currentDryRunScope() === undefined;

/** Whether a child given up is closed and undone by its parent's step (`settled-children.ts`, #1850). */
const isUndoneByParent = (deps: GraphDeps<string>): boolean =>
  deps.compensation?.trees !== undefined &&
  deps.remoteChildren?.settled !== undefined &&
  canHoldEntries(deps);

/**
 * The queue site of a child launched with a queued `placement`, when it can run
 * elsewhere — never in a dry run, whose children all run here —: its own thread (ADR-0022), a shared checkpointer and the instance's queue.
 */
export function remoteSiteOf(
  node: RuntimeNode,
  deps: GraphDeps<string>,
  entry: RemoteEntry,
): RemoteChildSite | undefined {
  const { frame, entered, run, initial, ended, child, checkpointer } = entry;
  const { thread } = entered;
  const children = deps.remoteChildren;
  const { placement } = node;
  if (placement === undefined || !isQueuedNow(placement)) return undefined;
  if (children === undefined || checkpointer === undefined || thread === undefined)
    return undefined;
  const { identity } = entered;
  return {
    children,
    checkpointer,
    pauses: deps.pause?.pauses,
    lostSpend: deps,
    tenantId: frame.execution.tenant.tenantId,
    executionId: identity.executionId,
    rootExecutionId: identity.rootExecutionId,
    parentExecutionId: identity.parentExecutionId,
    rootWorkflow: rootFactsOf(frame.execution).workflow.name,
    parentWorkflow: frame.execution.workflow.name,
    workflow: ended.workflow.name,
    depth: ended.depth,
    node: node.id,
    isRecursive: child.isRecursive,
    isUndoable: isUndoneByParent(child.deps),
    placement,
    ...boundOf(node, entry),
    run: {
      thread,
      threadId: run.threadId,
      ownerId: run.ownerId,
      input: run.input,
      initial,
      parent: parentRecordOf({ execution: frame.execution, step: frame.step }),
      // the chain's policies the child is masked by on any instance (#1150)
      piiPolicies: (deps.pii?.observed.policies ?? []).map((policy) => policy.name),
      ...pauseLinksOf(run),
      ...traceContextOf(frame),
    },
    signal: run.signal,
  };
}
